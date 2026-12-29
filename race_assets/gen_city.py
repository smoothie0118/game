# -*- coding: utf-8 -*-
"""城市街區模型（GLB）：沿賽道兩側排列的建築（5 種立面材質、可變寬深高），與 track.glb 同一座標系。
輸出：D:/downloads/race_assets/city.glb
"""
import json, math, struct, sys
import numpy as np

sys.stdout.reconfigure(encoding='utf-8')
OUT = 'D:/downloads/race_assets/city.glb'


def TR(a):
    d = np.arctan2(np.sin(a), np.cos(a))
    bend = 96 - 14 * np.cos(3 * d) - 5 * np.cos(5 * d)
    t = np.clip((.78 - np.abs(d)) / .26, 0, 1)
    s = t * t * (3 - 2 * t)
    return np.where(t > 0, bend + (86 / np.cos(d) - bend) * s, bend)


def H(a):
    return 4.2 * np.maximum(0, np.sin(2 * a - 1.5)) ** 2 + 1.0 * np.maximum(0, np.sin(3 * a + .7)) ** 2


def TR1(a):
    return float(TR(np.array(a)))


def H1(a):
    return float(H(np.array(a)))


rng = np.random.default_rng(20261229)
TILE_W, TILE_H = 12.0, 14.0  # 每張立面貼圖覆蓋的寬 x 高（4 開間 x 4 層）

# 每種材質：頂點、法線、uv、索引
mats = {}
def M(i):
    return mats.setdefault(i, {'pos': [], 'nor': [], 'uv': [], 'idx': []})


def quad(mi, p0, p1, p2, p3, n, uv):
    b = M(mi); base = len(b['pos'])
    for p, t in zip((p0, p1, p2, p3), uv):
        b['pos'].append([float(p[0]), float(p[1]), float(p[2])]); b['nor'].append([float(n[0]), float(n[1]), float(n[2])]); b['uv'].append([float(t[0]), float(t[1])])
    b['idx'] += [base, base + 1, base + 2, base, base + 2, base + 3]


def building(a, side, row, mat_id):
    """在角度 a、徑向側 side(+1 外/-1 內)、第 row 排放一棟樓"""
    depth = float(rng.uniform(15, 26)); width = float(rng.uniform(15, 30))
    h = float(rng.uniform(15, 42) if row == 0 else rng.uniform(28, 86))
    r_in = 17.2 + row * 34.0
    r = TR1(a) + side * (r_in + depth / 2)
    if side < 0 and r < depth * 0.9 + 8:
        return None
    # 切線方向（沿賽道）
    a2 = a + 0.01
    p0 = np.array([math.sin(a) * TR1(a), 0, math.cos(a) * TR1(a)])
    p1 = np.array([math.sin(a2) * TR1(a2), 0, math.cos(a2) * TR1(a2)])
    t = p1 - p0; t[1] = 0; t /= (np.linalg.norm(t) + 1e-9)
    rad = np.array([math.sin(a), 0, math.cos(a)])
    cx, cz = math.sin(a) * r, math.cos(a) * r
    base_y = H1(a) - 0.6
    # 8 個角（底面/頂面）
    def corner(sx, sz, y):
        return np.array([cx + t[0] * sx * width / 2 + rad[0] * sz * depth / 2, y, cz + t[2] * sx * width / 2 + rad[2] * sz * depth / 2])
    y0, y1 = base_y, H1(a) + h
    c = {(sx, sz): corner(sx, sz, 0) for sx in (-1, 1) for sz in (-1, 1)}
    def P(sx, sz, y):
        v = c[(sx, sz)].copy(); v[1] = y; return v
    uw = width / TILE_W; uh = (y1 - y0) / TILE_H
    # 面向賽道的牆（sz = -side）＋背面牆
    for sz, nrm in ((-1, -rad), (1, rad)):
        n = nrm * (1 if sz > 0 else 1)
        # 依序：(-1,sz) → (1,sz) 沿切線
        A_ = P(-1, sz, y0); B_ = P(1, sz, y0); C_ = P(1, sz, y1); D_ = P(-1, sz, y1)
        if sz > 0:
            quad(mat_id, A_, B_, C_, D_, rad, [(0, 0), (uw, 0), (uw, uh), (0, uh)])
        else:
            quad(mat_id, B_, A_, D_, C_, -rad, [(0, 0), (uw, 0), (uw, uh), (0, uh)])
    # 前後兩面（沿徑向）
    for sx, nrm in ((-1, -t), (1, t)):
        A_ = P(sx, -1, y0); B_ = P(sx, 1, y0); C_ = P(sx, 1, y1); D_ = P(sx, -1, y1)
        ud = depth / TILE_W
        if sx > 0:
            quad(mat_id, A_, B_, C_, D_, t, [(0, 0), (ud, 0), (ud, uh), (0, uh)])
        else:
            quad(mat_id, B_, A_, D_, C_, -t, [(0, 0), (ud, 0), (ud, uh), (0, uh)])
    # 屋頂
    quad(0, P(-1, -1, y1), P(1, -1, y1), P(1, 1, y1), P(-1, 1, y1), (0, 1, 0), [(0, 0), (1, 0), (1, 1), (0, 1)])
    # 屋頂女兒牆（四邊矮牆）
    ph = 0.85; pt_ = 0.35
    for (a0, b0, nn) in (
        ((-1, -1), (1, -1), -t),
        ((1, 1), (-1, 1), t),
        ((1, -1), (1, 1), rad),
        ((-1, 1), (-1, -1), -rad),
    ):
        p0 = P(*a0, y1); p1 = P(*b0, y1); p2 = np.array([p1[0], y1 + ph, p1[2]]); p3 = np.array([p0[0], y1 + ph, p0[2]])
        quad(0, p0, p1, p2, p3, (nn[0], 0, nn[2]), [(0, 0), (1, 0), (1, 1), (0, 1)])
    # 屋頂冷氣／機電箱
    for k in range(int(rng.integers(1, 4))):
        sx = float(rng.uniform(-.7, .7)) * width / 2; sz = float(rng.uniform(-.6, .6)) * depth / 2
        uw = float(rng.uniform(1.6, 3.2)); ud = float(rng.uniform(1.4, 2.6)); uh = float(rng.uniform(.8, 1.7))
        bx = cx + t[0] * sx + rad[0] * sz; bz = cz + t[2] * sx + rad[2] * sz
        def Q(sx2, sz2, yy): return np.array([bx + t[0] * sx2 * uw / 2 + rad[0] * sz2 * ud / 2, yy, bz + t[2] * sx2 * uw / 2 + rad[2] * sz2 * ud / 2])
        yb = y1; yt = y1 + uh
        for (sa, sb, nn) in (((-1, -1), (1, -1), -t), ((1, 1), (-1, 1), t), ((1, -1), (1, 1), rad), ((-1, 1), (-1, -1), -rad)):
            quad(0, Q(*sa, yb), Q(*sb, yb), Q(*sb, yt), Q(*sa, yt), (nn[0], 0, nn[2]), [(0, 0), (1, 0), (1, 1), (0, 1)])
        quad(0, Q(-1, -1, yt), Q(1, -1, yt), Q(1, 1, yt), Q(-1, 1, yt), (0, 1, 0), [(0, 0), (1, 0), (1, 1), (0, 1)])
    # 一樓店面落地玻璃（面向賽道）
    if width > 16 and h > 18:
        gs = 4.2; sz = -1
        A_ = corner(-.94, sz, y0 + .25); B_ = corner(.94, sz, y0 + .25); C_ = corner(.94, sz, y0 + gs); D_ = corner(-.94, sz, y0 + gs)
        quad(6, B_, A_, D_, C_, -rad, [(0, 0), (uw, 0), (uw, 1), (0, 1)])
    return (width + rng.uniform(1.5, 4.0))


# 沿賽道兩側配置
for side in (1, -1):
    for row in (0, 1):
        if side < 0 and row == 1:
            continue
        a = 0.0
        while a < 2 * math.pi - 0.02:
            rr = TR1(a) + side * (15.8 + row * 32.0 + 10)
            rr = max(rr, 30)
            step = 1.0 / rr
            w = building(a, side, row, int(rng.integers(1, 6)))
            if w is None:
                a += 0.03
            else:
                a += (w + 2.0) / rr

print('buildings prims:', {k: len(v['pos']) // 4 for k, v in mats.items()})

# ── 輸出 GLB ──
bin_parts = []; offset = 0; views = []; accessors = []; images = []; textures = []
samplers = [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
materials = []; prims_out = []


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
    images.append({'uri': uri}); textures.append({'source': len(images) - 1, 'sampler': 0})
    return len(textures) - 1


for mi in sorted(mats.keys()):
    b = mats[mi]
    pos = np.array(b['pos'], dtype='<f4'); nor = np.array(b['nor'], dtype='<f4'); uv = np.array(b['uv'], dtype='<f4'); idx = np.array(b['idx'], dtype='<u4')
    accessors.append({'bufferView': add_view(pos.tobytes(), 34962), 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()}); ap = len(accessors) - 1
    accessors.append({'bufferView': add_view(nor.tobytes(), 34962), 'componentType': 5126, 'count': len(nor), 'type': 'VEC3'}); an = len(accessors) - 1
    accessors.append({'bufferView': add_view(uv.tobytes(), 34962), 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'}); au = len(accessors) - 1
    accessors.append({'bufferView': add_view(idx.tobytes(), 34963), 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}); ai = len(accessors) - 1
    prims_out.append({'attributes': {'POSITION': ap, 'NORMAL': an, 'TEXCOORD_0': au}, 'indices': ai, 'material': len(materials), 'mode': 4})
    if mi == 0:
        m = {'name': 'city_roof', 'pbrMetallicRoughness': {'baseColorFactor': [0.22, 0.23, 0.26, 1], 'metallicFactor': 0.0, 'roughnessFactor': 0.9}}
    elif mi == 6:
        m = {'name': 'city_shopfront', 'pbrMetallicRoughness': {'baseColorFactor': [0.10, 0.16, 0.24, 1], 'metallicFactor': 0.35, 'roughnessFactor': 0.16}}
    else:
        m = {'name': 'city_facade_%d' % mi, 'pbrMetallicRoughness': {'baseColorFactor': [1, 1, 1, 1], 'metallicFactor': 0.05, 'roughnessFactor': 0.62,
             'baseColorTexture': {'index': add_tex('tex/facade_%d.webp?v=97' % mi)}}}
    materials.append(m)

blob = b''.join(bin_parts)
gltf = {
    'asset': {'version': '2.0', 'generator': 'zongxin-gen-city'},
    'scene': 0, 'scenes': [{'nodes': [0]}],
    'nodes': [{'name': 'LingPetCity', 'mesh': 0}],
    'meshes': [{'name': 'city', 'primitives': prims_out}],
    'materials': materials, 'textures': textures, 'images': images, 'samplers': samplers,
    'accessors': accessors, 'bufferViews': views, 'buffers': [{'byteLength': len(blob)}],
}
j = json.dumps(gltf, separators=(',', ':')).encode('utf-8'); j += b' ' * ((-len(j)) % 4)
blob += b'\0' * ((-len(blob)) % 4)
glb = struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(j) + 8 + len(blob)) + struct.pack('<I4s', len(j), b'JSON') + j + struct.pack('<I4s', len(blob), b'BIN\0') + blob
open(OUT, 'wb').write(glb)
print('written', OUT, len(glb) // 1024, 'KB')
