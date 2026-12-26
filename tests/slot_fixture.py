"""Small PE32 data fixture with two profile literals. No runnable program."""
import struct


def stock_image(mutex):
    image = bytearray(2048)
    pe = 0x80
    image[:2] = b"MZ"
    struct.pack_into("<I", image, 60, pe)
    struct.pack_into("<4sHH12xH", image, pe, b"PE\0\0", 0x14c, 2, 224)
    struct.pack_into("<H", image, pe+24, 0x10b)
    struct.pack_into("<I", image, pe+52, 0x400000)
    struct.pack_into("<I", image, pe+80, 0x3000)
    for index, (name, size, rva, length, start, flags) in enumerate((
        (b".text", 496, 0x1000, 512, 512, 0x60000020),
        (b".rdata", 300, 0x2000, 1024, 1024, 0x40000040),
    )):
        struct.pack_into("<8sIIII12xI", image, pe+248+40*index,
                         name, size, rva, length, start, flags)
    image[1056:1056+len(mutex)] = mutex
    image[1120:1128] = b"CIV.INI\0"
    image[1160:1168] = b"cIv.InI\0"
    for pos, ref in ((521, 1160), (613, 1120), (691, 1160)):
        image[pos-1] = 0x68
        struct.pack_into("<I", image, pos, 0x402000+ref-1024)
    return bytes(image)
