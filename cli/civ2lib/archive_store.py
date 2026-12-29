"""Local storage for verified active managed records. No network or game access.

Each version has a complete extent map, not a chain to walk. A published byte
range is never writable through this API. A crash can leave an unreferenced
tail, never a new committed length in an older version's manifest.
"""
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile

MARKER = 'executions/.packed-v1'
LIMIT = 128 * 1024**2


def check(ok):
    if not ok:
        raise ValueError("invalid archive object store")


def _path(root, name):
    check(type(name) is str and re.fullmatch(r'objects-[a-zA-Z0-9_-]{1,64}', name))
    path = root / name
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    return path


def _create(root):
    fd, name = tempfile.mkstemp(dir=root, prefix='objects-')
    os.close(fd)
    return Path(name)


def append(versions, prior, old, files, mutable):
    """Caller holds the per-game write lock and has verified the prior bytes."""
    path = _path(versions, prior['name']) if prior else None
    # After a torn append, rebase on fresh storage. Never truncate a file
    # another historical version might reference or trust the leftover bytes.
    if not prior or path.stat().st_size != prior['end']:
        path = _create(versions)
        prior = dict(parts={}, end=0)
    offset = prior['end']
    parts = dict(prior['parts'])
    additions = []
    for key, data in files.items():
        if key in mutable:
            check(key not in parts)
            continue
        if key not in parts:
            parts[key] = []
        elif data is old[key] or data == old[key]:
            continue
        else:
            check(key.endswith('.jsonl') and data.startswith(old[key]))
            data = data[len(old[key]):]
        if data:
            parts[key] = [*parts[key], [offset, len(data)]]
            offset += len(data)
            additions.append(data)
    check(offset <= LIMIT and parts.keys() <= files.keys())
    if additions:
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW), 'ab') as stream:
            st = os.fstat(stream.fileno())
            check(st.st_nlink == 1 and st.st_size == prior['end'])
            stream.writelines(additions)
            stream.flush()
            os.fsync(stream.fileno())
    return dict(v=1, name=path.name, end=offset, parts=parts)


def restore(versions, store, inventory):
    """Verify physical ranges including old content. Never trust a stat cache."""
    check(type(store) is dict and set(store)=={'v','name','parts','end'} and
          type(store['v']) is int and store['v']==1)
    end, parts = store['end'], store['parts']
    check(type(end) is int and 0 < end <= LIMIT and type(parts) is dict and
          0 < len(parts) <= 8001 and parts.keys() <= inventory.keys())
    path = _path(versions, store['name'])
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
        check(os.fstat(f.fileno()).st_nlink == 1)
        data = f.read(end)
    check(len(data) == end)
    ranges = []
    for key, spans in parts.items():
        check(type(spans) is list and (key.endswith('.jsonl') or len(spans)<=1))
        total = last = 0
        for item in spans:
            check(type(item) is list and len(item)==2 and all(type(n) is int for n in item))
            offset, length = item
            check(length > 0 and last <= offset <= end-length)
            total += length
            last = offset + length
            ranges.append((offset,last))
        check(type(inventory[key]) is list and len(inventory[key])==2 and
              type(inventory[key][0]) is int and total == inventory[key][0])
    cursor = 0
    for start,stop in sorted(ranges):
        check(start==cursor)
        cursor=stop
    check(cursor==end)
    # Caller checks every logical file against the trusted prefix (hot) or
    # hashes and replays the entire archive independently (cold).
    return {key:b''.join(data[start:start+n] for start,n in spans) for key,spans in parts.items()}


def marker(raw):
    return hashlib.sha256(raw).hexdigest().encode('ascii')
