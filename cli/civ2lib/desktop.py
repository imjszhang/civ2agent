"""Fence whole CLI operations, including the gaps between their pipe calls."""
from contextlib import contextmanager

from civ2lib.config import games_dir
from civ2lib.store import SessionError


def _present(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


@contextmanager
def writer_guard(writing=True):
    if not writing:
        yield
        return
    # Windows opens ordinary files with shared read/write. The helper probes
    # this file with share mode zero AFTER the durable pause is installed.
    # Either we see the pause, or the helper sees this handle and refuses.
    root = games_dir()
    try:
        # No live game or gateway yet. A failed standalone "new" must
        # leave the destination untouched.
        if not any(_present(root / name) for name in (".active", ".operations.index", ".desktop.json")):
            handle = None
        else:
            handle = (root / ".desktop.writers").open("ab")
    except OSError as exc:
        raise SessionError("desktop_unverified", "无法核对人工接管状态", dispatched=False) from exc
    if handle is None:
        yield
        return
    with handle:
        try:
            paused = _present(root / ".desktop.json")
        except OSError as exc:
            raise SessionError("desktop_unverified", "无法核对人工接管状态", dispatched=False) from exc
        if paused:
            raise SessionError("desktop_paused", "人工接管或返回核验中，未执行操作", dispatched=False)
        yield
