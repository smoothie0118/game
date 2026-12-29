# -*- coding: utf-8 -*-
"""3D 賽道模型（GLB）：城市街道賽道 — 柏油路面、車道虛線、邊線、路緣、人行道、擋土牆、藍黃水泥護欄。
座標系與遊戲一致：x = sin(a)*r, z = cos(a)*r, y = H(a)+高度；徑向偏移 d 與物理碰撞相同。
輸出：D:/downloads/race_assets/track.glb
"""
import json, struct, sys
import numpy as np

sys.stdout.reconfigure(encoding='utf-8')
OUT = 'D:/downloads/race_assets/track.glb'
N = 720


def TR(a):
    d = np.arctan2(np.sin(a), np.cos(a))
    bend = 96 - 14 * np.cos(3 * d) - 5 * np.cos(5 * d)
    t = np.clip((.78 - np.abs(d)) / .26, 0, 1)
    s = t * t * (3 - 2 * t)
    return np.where(t > 0, bend + (86 / np.cos(d) - bend) * s, bend)


def H(a):
    return 4.2 * np.maximum(0, np.sin(2 * a - 1.5)) ** 2 + 1.0 * np.maximum(0, np.sin(3 * a + .7)) ** 2


A = np.arange(N) * (2 * np.pi / N)
R0 = TR(A)
P = np.stack([np.sin(A) * R0, H(A), np.cos(A) * R0], axis=1)
seg = np.linalg.norm(np.roll(P, -1, axis=0) - P, axis=1)
L = float(seg.sum())
VREP = round(L / 8.0)
print('賽道總長 %.1f，路面 v 重複 %d 次' % (L, VREP))


def pt(a, d, y):
    r = TR(a) + d
    return np.stack([np.sin(a) * r, H(a) + y, np.cos(a) * r], axis=-1)


class Builder:
    def __init__(self):
        self.prims = {}

    def prim(self, name):
        return self.prims.setdefault(name, {'pos': [], 'nor': [], 'uv': [], 'col': [], 'idx': [], 'n': 0})

    def add_strip(self, name, profile, color=None, uv_fn=None, flip=False):
        b = self.prim(name); M = len(profile)
        S = np.zeros((N, M, 3))
        for j, (d, y) in enumerate(profile):
            S[:, j, :] = pt(A, d, y)
        dSdd = np.zeros_like(S)
        for j in range(M):
            dSdd[:, j, :] = S[:, min(M - 1, j + 1), :] - S[:, max(0, j - 1), :]
        dSda = np.roll(S, -1, axis=0) - np.roll(S, 1, axis=0)
        nrm = np.cross(dSdd, dSda)
        ln = np.linalg.norm(nrm, axis=2, keepdims=True); ln[ln == 0] = 1
        nrm = nrm / ln
        base = b['n']
        for i in range(N):
            for j in range(M):
                b['pos'].append(S[i, j].tolist()); b['nor'].append(nrm[i, j].tolist())
                u, v = uv_fn(i, j, profile) if uv_fn is not None else (j / (M - 1), i / N)
                b['uv'].append([u, v])
                if color is not None:
                    b['col'].append(list(color(i, j)) + [1.0])
        for i in range(N):
            i2 = (i + 1) % N
            for j in range(M - 1):
                p0 = base + i * M + j; p1 = p0 + 1; p2 = base + i2 * M + j + 1; p3 = base + i2 * M + j
                b['idx'] += ([p0, p3, p2, p0, p2, p1] if flip else [p0, p2, p3, p0, p1, p2])
        b['n'] = base + N * M

    def add_wall(self, name, d, y0, y1, uv_fn, color=None):
        """沿賽道的垂直牆面（d 固定；y1=None 表示落到地面 y=-0.25）"""
        b = self.prim(name); base = b['n']
        S = np.zeros((N, 2, 3))
        for j, y in enumerate((y0, y1)):
            if y is None:
                S[:, j, :] = pt(A, d, 0.0); S[:, j, 1] = -0.25
            else:
                S[:, j, :] = pt(A, d, y)
        rad = np.stack([np.sin(A), np.zeros(N), np.cos(A)], axis=1)
        nv = -rad if d > 0 else rad
        for i in range(N):
            for j in range(2):
                b['pos'].append(S[i, j].tolist()); b['nor'].append(nv[i].tolist())
                u, v = uv_fn(i, j, S)
                b['uv'].append([u, v])
                if color is not None:
                    b['col'].append(list(color) + [1.0])
        for i in range(N):
            i2 = (i + 1) % N
            p0 = base + i * 2; p1 = p0 + 1; p2 = base + i2 * 2 + 1; p3 = base + i2 * 2
            b['idx'] += ([p0, p2, p1, p0, p3, p2] if d > 0 else [p0, p1, p2, p0, p2, p3])
        b['n'] = base + N * 2


B = Builder()

# 1. 路面（d -8..8）
B.add_strip('road', [(-8.0, 0.0), (0.0, 0.0), (8.0, 0.0)], uv_fn=lambda i, j, p: [j / (len(p) - 1) * 2.0, i / N * VREP])
# 2. 白色邊線
B.add_strip('line', [(-7.72, 0.012), (-7.45, 0.012)], uv_fn=lambda i, j, p: [0, 0])
B.add_strip('line', [(7.45, 0.012), (7.72, 0.012)], uv_fn=lambda i, j, p: [0, 0])


# 3. 車道虛線（d = ±2.65）
def dash_col(i, j):
    return (0.92, 0.92, 0.9) if (i % 12) < 6 else (0.16, 0.17, 0.19)


for d0 in (-2.65, 2.65):
    B.add_strip('dash', [(d0 - 0.09, 0.014), (d0 + 0.09, 0.014)], color=dash_col, uv_fn=lambda i, j, p: [0, 0])

# 4. 路緣石
for k in (-1, 1):
    prof = [(k * 8.0, 0.0), (k * 8.12, 0.16), (k * 8.42, 0.16), (k * 8.42, 0.0)]
    if k < 0:
        prof = prof[::-1]
    B.add_strip('curb', prof, uv_fn=lambda i, j, p: [j / (len(p) - 1), i / N * VREP * 0.5])

# 5. 人行道 + 外緣擋土牆
for k in (-1, 1):
    prof = [(k * 8.42, 0.16), (k * 15.6, 0.16)]
    if k < 0:
        prof = prof[::-1]
    B.add_strip('walk', prof, uv_fn=lambda i, j, p: [j * 1.2, i / N * VREP * 1.5], flip=(k < 0))
    B.add_wall('wall', k * 15.6, 0.16, None, uv_fn=lambda i, j, S: [i / N * VREP * 1.2, j * 1.0])

# 6. 藍黃水泥護欄（澤西護欄剖面）
for k in (-1, 1):
    prof = [(k * 8.55, 0.0), (k * 8.62, 0.28), (k * 8.82, 0.98), (k * 8.86, 1.08), (k * 9.06, 1.08), (k * 9.10, 0.98), (k * 9.30, 0.28), (k * 9.37, 0.0)]
    if k < 0:
        prof = prof[::-1]
    B.add_strip('barrier', prof, uv_fn=lambda i, j, p: [i / N * (L / 4.0), p[j][1] / 1.08], flip=(k < 0))

MATS = {
    'road': {'name': 'track_road', 'base': 'tex/asphalt.webp?v=97', 'normal': 'tex/asphalt_n.webp?v=97', 'rough': 0.95, 'metal': 0.02},
    'line': {'name': 'track_line', 'color': [0.86, 0.86, 0.84, 1], 'rough': 0.55, 'metal': 0.0},
    'dash': {'name': 'track_dash', 'color': [1, 1, 1, 1], 'rough': 0.6, 'metal': 0.0, 'vcol': True},
    'curb': {'name': 'track_curb', 'base': 'tex/sidewalk.webp?v=97', 'rough': 0.8, 'metal': 0.0, 'double': True, 'tint': [0.82, 0.82, 0.84, 1]},
    'walk': {'name': 'track_walk', 'base': 'tex/sidewalk.webp?v=97', 'normal': 'tex/sidewalk_n.webp?v=97', 'rough': 0.9, 'metal': 0.0, 'double': True},
    'wall': {'name': 'track_wall', 'base': 'tex/sidewalk.webp?v=97', 'rough': 0.92, 'metal': 0.0, 'double': True, 'tint': [0.7, 0.7, 0.72, 1]},
    'barrier': {'name': 'track_barrier', 'base': 'tex/barrier.webp?v=97', 'rough': 0.78, 'metal': 0.0, 'double': True},
}

bin_parts = []; offset = 0; views = []; accessors = []; images = []; textures = []
samplers = [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
materials = []; prims_out = []; tex_index = {}


def add_view(data, target=None):
    global offset
    pad = (-offset) % 4
    if pad:
        bin_parts.append(b'\0' * pad); offset += pad
    v = {'buffer': 0, 'byteOffset': offset, 'byteLength': len(data)}
    if target:
        v['target'] = target
    views.append(v); bin_parts.append(data); offset += len(data)
    return len(views) - 1


def add_tex(uri):
    if uri in tex_index:
        return tex_index[uri]
    images.append({'uri': uri}); textures.append({'source': len(images) - 1, 'sampler': 0})
    tex_index[uri] = len(textures) - 1
    return tex_index[uri]


for key, b in B.prims.items():
    if not b['pos']:
        continue
    cfg = MATS[key]
    pos = np.array(b['pos'], dtype='<f4'); nor = np.array(b['nor'], dtype='<f4'); uv = np.array(b['uv'], dtype='<f4')
    idx = np.array(b['idx'], dtype='<u4')
    accessors.append({'bufferView': add_view(pos.tobytes(), 34962), 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()})
    ap = len(accessors) - 1
    accessors.append({'bufferView': add_view(nor.tobytes(), 34962), 'componentType': 5126, 'count': len(nor), 'type': 'VEC3'}); an = len(accessors) - 1
    accessors.append({'bufferView': add_view(uv.tobytes(), 34962), 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'}); au = len(accessors) - 1
    attrs = {'POSITION': ap, 'NORMAL': an, 'TEXCOORD_0': au}
    if cfg.get('vcol'):
        col = (np.clip(np.array(b['col'], dtype='<f4'), 0, 1) * 255).round().astype('u1')
        accessors.append({'bufferView': add_view(col.tobytes(), 34962), 'componentType': 5121, 'normalized': True, 'count': len(col), 'type': 'VEC4'})
        attrs['COLOR_0'] = len(accessors) - 1
    accessors.append({'bufferView': add_view(idx.tobytes(), 34963), 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'})
    prims_out.append({'attributes': attrs, 'indices': len(accessors) - 1, 'material': len(materials), 'mode': 4})
    m = {'name': cfg['name'], 'pbrMetallicRoughness': {'metallicFactor': cfg['metal'], 'roughnessFactor': cfg['rough']}, 'doubleSided': bool(cfg.get('double', False))}
    if 'color' in cfg:
        m['pbrMetallicRoughness']['baseColorFactor'] = cfg['color']
    if 'tint' in cfg:
        m['pbrMetallicRoughness']['baseColorFactor'] = cfg['tint']
    if 'base' in cfg:
        m['pbrMetallicRoughness']['baseColorTexture'] = {'index': add_tex(cfg['base'])}
    if 'normal' in cfg:
        m['normalTexture'] = {'index': add_tex(cfg['normal']), 'scale': 1.0}
    materials.append(m)
    print('prim %-8s verts %6d tris %6d' % (key, len(pos), len(idx) // 3))

blob = b''.join(bin_parts)
gltf = {
    'asset': {'version': '2.0', 'generator': 'zongxin-gen-track-city'},
    'scene': 0, 'scenes': [{'nodes': [0]}],
    'nodes': [{'name': 'LingPetStreetCircuit', 'mesh': 0}],
    'meshes': [{'name': 'track', 'primitives': prims_out}],
    'materials': materials, 'textures': textures, 'images': images, 'samplers': samplers,
    'accessors': accessors, 'bufferViews': views, 'buffers': [{'byteLength': len(blob)}],
}
j = json.dumps(gltf, separators=(',', ':')).encode('utf-8')
j += b' ' * ((-len(j)) % 4)
blob += b'\0' * ((-len(blob)) % 4)
glb = struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(j) + 8 + len(blob)) + struct.pack('<I4s', len(j), b'JSON') + j + struct.pack('<I4s', len(blob), b'BIN\0') + blob
open(OUT, 'wb').write(glb)
print('written', OUT, len(glb) // 1024, 'KB')
