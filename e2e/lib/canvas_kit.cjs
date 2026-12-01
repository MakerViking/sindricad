// Shared by the canvas e2e scripts: the test picture, written as a PNG with
// nothing but zlib, so the scripts need no image library.
const zlib = require("zlib");

const IMG_W = 400, IMG_H = 200;
const DOTS = [[100, 60], [300, 60]];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** 400 x 200 RGB: white, two red dots (radius 8 px) at DOTS, a blue block in
 *  the top-left corner so orientation and flips can be seen. */
function testPng() {
  const raw = Buffer.alloc((IMG_W * 3 + 1) * IMG_H);
  for (let y = 0; y < IMG_H; y++) {
    raw[y * (IMG_W * 3 + 1)] = 0; // filter: none
    for (let x = 0; x < IMG_W; x++) {
      let rgb = [255, 255, 255];
      if (x < 60 && y < 30) rgb = [40, 90, 230];
      for (const [dx, dy] of DOTS) if ((x - dx) ** 2 + (y - dy) ** 2 <= 8 * 8) rgb = [230, 0, 0];
      raw.set(rgb, y * (IMG_W * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(IMG_W, 0); ihdr.writeUInt32BE(IMG_H, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

module.exports = { testPng, IMG_W, IMG_H, DOTS };
