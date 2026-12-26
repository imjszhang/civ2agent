"""Small, same-volume publications. Retries here never run a game command."""
from functools import lru_cache
import os
import stat
import tempfile
import time


@lru_cache(maxsize=1)
def _kernel():
    import ctypes
    from ctypes import wintypes as w
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    dll.CreateFileW.argtypes = (w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE)
    dll.CreateFileW.restype = w.HANDLE
    dll.SetFileInformationByHandle.argtypes = (w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD)
    dll.SetFileInformationByHandle.restype = w.BOOL
    dll.CloseHandle.argtypes = (w.HANDLE,)
    dll.CloseHandle.restype = w.BOOL
    return dll


def read(path):
    """An observer can finish reading its old file even while a new one becomes current."""
    if os.name != "nt":
        return path.read_bytes()
    import ctypes
    import msvcrt
    api = _kernel()
    # GENERIC_READ, FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL
    handle = api.CreateFileW(str(path), 0x80000000, 7, None, 3, 0x80, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        api.CloseHandle(handle)
        raise
    with os.fdopen(fd, "rb") as stream:
        return stream.read()


def sharing_error(exc):
    return getattr(exc, "winerror", None) in (5, 32, 33)


def retry(operation, *args):
    # MoveFileEx can report ERROR_ACCESS_DENIED as well as a sharing/lock
    # violation. Bound the total sleep to < 0.5 s even for a permanent ACL.
    for delay in (0.005, 0.010, 0.020, 0.040, 0.080, 0.120, 0.180, None):
        try:
            return operation(*args)
        except OSError as exc:
            if delay is None or not sharing_error(exc):
                raise
            time.sleep(delay)


def sync_write(stream, data):
    stream.write(data)
    stream.flush()
    os.fsync(stream.fileno())


def _replace_shared(source, target):
    """Win10+ FileRenameInfoEx lets an existing SHARE_DELETE reader finish."""
    import ctypes
    from ctypes import wintypes as w

    class RenameInfo(ctypes.Structure):
        _fields_ = [("flags", w.DWORD), ("root", w.HANDLE), ("length", w.DWORD), ("name", w.WCHAR * 1)]

    name = os.path.abspath(target).encode("utf-16-le")
    buf = ctypes.create_string_buffer(ctypes.sizeof(RenameInfo) + len(name))
    info = RenameInfo.from_buffer(buf)
    info.flags = 0x01 | 0x02  # REPLACE_IF_EXISTS | POSIX_SEMANTICS. Respect read-only attributes.
    info.length = len(name)
    ctypes.memmove(ctypes.addressof(buf) + RenameInfo.name.offset, name, len(name))
    api = _kernel()
    # DELETE, FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL
    handle = api.CreateFileW(str(source), 0x10000, 7, None, 3, 0x80, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if api.SetFileInformationByHandle(handle, 22, buf, len(buf)):
            return True
        code = ctypes.get_last_error()
        if code in (1, 50, 87, 120, 124):  # Unsupported information class, flags or filesystem
            return False
        raise ctypes.WinError(code)
    finally:
        api.CloseHandle(handle)


def _stamp(path):
    try:
        entry = os.lstat(path)
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or
            getattr(entry, "st_file_attributes", 0) & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_READONLY)):
        raise PermissionError("unsafe publication path", str(path))
    return entry.st_dev, entry.st_ino, entry.st_size, entry.st_mtime_ns


def _publish_windows(source, target):
    """Keep a single retry budget. A different generation must never be replaced."""
    staged, previous = retry(_stamp, source), retry(_stamp, target)
    if not staged or previous and (staged[0] != previous[0] or staged == previous):
        raise OSError("publication requires distinct files on one volume")
    extended = bool(previous and previous[1] and staged[1])

    def check():
        if _stamp(source) != staged or _stamp(target) != previous:
            raise FileExistsError("publication files changed")

    def publish():
        nonlocal extended
        check()
        try:
            os.replace(source, target)
        except OSError as exc:
            # MoveFileEx may report ACCESS_DENIED even when every reader
            # granted DELETE sharing. Never use the extension for a new
            # destination or to work around an explicit lock violation.
            if not extended or getattr(exc, "winerror", None) != 5:
                raise
            check()
            if not _replace_shared(source, target):
                extended = False
                raise

    retry(publish)


def replace(path, data, staging=None):
    """Do not truncate a previous writer's temporary file, even after a crash."""
    fd, name = tempfile.mkstemp(dir=staging or path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            sync_write(stream, data)
        if os.name == "nt":
            _publish_windows(name, path)
        else:
            retry(os.replace, name, path)
    finally:
        if os.path.exists(name):
            retry(os.unlink, name)
