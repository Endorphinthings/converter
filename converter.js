const PRO_BUILD = "endorphinProfessionalEdition2.5.2.5052";
const LE_BUILD = "endorphinLearningEdition2.7.1.7332";
const SIG_LE = hexToBytes("711B8D34C67E406C4396E643ADBD7D3B");
const SIG_PRO = hexToBytes("72A005A1C19E8DE3CC947005D5DE5363");
const KEY = makeKey();
const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);

function hexToBytes(h) {
  const r = new Uint8Array(h.length / 2);
  for (let i = 0; i < r.length; i++) {
    r[i] = parseInt(h.substr(2 * i, 2), 16);
  }
  return r;
}

function makeKey() {
  const enc = new TextEncoder();
  const s1 = enc.encode("09730b838dfc44ebb096309ef5125ef");
  const s2 = enc.encode("7178b59a554f4e819c538e8046714fa");
  const a = new Uint8Array(32);
  const b = new Uint8Array(32);
  const k = new Uint8Array(32);
  a.set(s1);
  b.set(s2);
  for (let i = 0; i < 32; i++) {
    k[i] = a[i] ^ b[i];
  }
  return k;
}

function tailIs(d, sig) {
  if (d.length < 16) return false;
  const off = d.length - 16;
  for (let i = 0; i < 16; i++) {
    if (d[off + i] !== sig[i]) return false;
  }
  return true;
}

function concatBytes(a, b) {
  const r = new Uint8Array(a.length + b.length);
  r.set(a, 0);
  r.set(b, a.length);
  return r;
}

function uint32LE(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val, true);
  return b;
}

function readUint32LE(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
}

function adler32(d) {
  let a = 1, b = 0, i = 0;
  while (i < d.length) {
    const n = Math.min(5552, d.length - i);
    for (let j = 0; j < n; j++) {
      a += d[i + j];
      b += a;
    }
    a %= 65521;
    b %= 65521;
    i += n;
  }
  return ((b << 16) | a) >>> 0;
}

async function runStream(stream, inputBytes) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks = new Array();
  let total = 0;
  const writeP = writer.write(inputBytes).then(() => writer.close());
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.length;
  }
  await writeP;
  const out = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks.at(i), pos);
    pos += chunks.at(i).length;
  }
  return out;
}

async function inflateZlib(data, count) {
  const rawDeflate = data.subarray(2, count - 4);
  return await runStream(new DecompressionStream("deflate-raw"), rawDeflate);
}

async function deflateZlib(raw) {
  const compressed = await runStream(new CompressionStream("deflate-raw"), raw);
  const ad = adler32(raw);
  const out = new Uint8Array(2 + compressed.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(compressed, 2);
  new DataView(out.buffer).setUint32(2 + compressed.length, ad, false);
  return out;
}

async function readLE(data) {
  if (!tailIs(data, SIG_LE)) throw new Error("not a Learning Edition file (signature missing)");
  const bl = data.length - 16;
  if (bl <= 0 || bl % 16 !== 0) throw new Error("corrupt file (bad length)");
  const ck = await crypto.subtle.importKey("raw", KEY, { name: "AES-CBC" }, false, Array.of("decrypt"));
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, ck, data.subarray(0, bl)));
  } catch (e) {
    throw new Error("bad padding (wrong key or corrupt file)");
  }
  if (plain.length < 10) throw new Error("decrypted payload too short");
  const expected = readUint32LE(plain, plain.length - 4);
  const xml = await inflateZlib(plain, plain.length - 4);
  if (xml.length !== expected) throw new Error("size check failed");
  return new TextDecoder("utf-8").decode(xml);
}

async function writeLE(xml) {
  const raw = new TextEncoder().encode(xml);
  const payload = concatBytes(await deflateZlib(raw), uint32LE(raw.length));
  const ck = await crypto.subtle.importKey("raw", KEY, { name: "AES-CBC" }, false, Array.of("encrypt"));
  const enc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, ck, payload));
  return concatBytes(enc, SIG_LE);
}

async function readPro(data) {
  if (!tailIs(data, SIG_PRO)) throw new Error("not a 2.5.2 Professional file (signature missing)");
  if (data.length < 26) throw new Error("file too short");
  const expected = readUint32LE(data, data.length - 20);
  const xml = await inflateZlib(data, data.length - 20);
  if (xml.length !== expected) throw new Error("size check failed");
  return new TextDecoder("utf-8").decode(xml);
}

async function writePro(xml) {
  const raw = new TextEncoder().encode(xml);
  return concatBytes(concatBytes(await deflateZlib(raw), uint32LE(raw.length)), SIG_PRO);
}

function attr(tag, name, def) {
  const m = tag.match(new RegExp("\\b" + name + '="([^"]*)"'));
  return m ? m.at(1) : def;
}

function poseHeader(xml, release, build) {
  const m = xml.match(new RegExp(LT + "Pose\\b[^" + GT + "]*" + GT));
  if (!m) throw new Error("no Pose element found");
  const tag = m.at(0);
  const hdr = LT + 'Pose character="' + attr(tag, "character", "character01") +
    '" refFrame="' + attr(tag, "refFrame", "Parent") +
    '" releaseVersion="' + release + '" buildVersion="' + build + '"' + GT;
  return xml.slice(0, m.index) + hdr + xml.slice(m.index + tag.length);
}

function sceneHeader(xml, release, build) {
  const m = xml.match(new RegExp(LT + "Scene\\b[^" + GT + "]*" + GT));
  if (!m) throw new Error("no Scene element found");
  const tag = m.at(0);
  const hdr = LT + 'Scene characterVersion="' + attr(tag, "characterVersion", "4") +
    '" useDefaultGround="' + attr(tag, "useDefaultGround", "true") +
    '" cpuType="' + attr(tag, "cpuType", "Athlon") +
    '" releaseVersion="' + release + '" buildVersion="' + build + '"' + GT;
  return xml.slice(0, m.index) + hdr + xml.slice(m.index + tag.length);
}

function setAttr(tag, name, val) {
  const re = new RegExp("\\b" + name + '="[^"]*"');
  if (re.test(tag)) return tag.replace(re, name + '="' + val + '"');
  return tag.slice(0, -1) + " " + name + '="' + val + '"' + GT;
}

function charHeader(xml, release, build) {
  const m = xml.match(new RegExp(LT + "Character\\b[^" + GT + "]*" + GT));
  if (!m) throw new Error("no Character element found");
  const orig = m.at(0);
  const tag = setAttr(setAttr(orig, "releaseVersion", release), "buildVersion", build);
  return xml.slice(0, m.index) + tag + xml.slice(m.index + orig.length);
}

function charDowngrade(xml) {
  const m = xml.match(new RegExp(LT + "Character\\b[^" + GT + "]*" + GT));
  if (!m) return xml;
  const orig = m.at(0);
  let tag = setAttr(orig, "typeName", "skeletalCharacter2.5");
  tag = tag.replace(new RegExp(' (displayName|scaleFactor|refScaleFactor|timelineTrackCount)="[^"]*"', "g"), "");
  xml = xml.slice(0, m.index) + tag + xml.slice(m.index + orig.length);
  const fluidRe = new RegExp("[ \\t]*" + LT + "FluidObject\\b[\\s\\S]*?" + LT + "/FluidObject" + GT + "[ \\t]*\\r?\\n", "g");
  return xml.replace(fluidRe, "");
}

function stripDecimals(xml) {
  return xml.replace(new RegExp('( b(\\w+)="[0-9a-fA-F]{8}") \\2="[^"]*"', "g"), "$1");
}

function splitChildren(inner) {
  const tagRe = new RegExp(LT + "(/?)([A-Za-z_][\\w.-:]*)[^" + LT + GT + "]*?(/?)" + GT, "g");
  const list = new Array();
  let depth = 0, name = null, start = 0, m;
  while ((m = tagRe.exec(inner)) !== null) {
    const full = m.at(0);
    const closing = m.at(1).length > 0;
    const selfClose = m.at(3).length > 0;
    if (closing) {
      depth--;
      if (depth === 0) list.push({ name: name, text: inner.slice(start, m.index + full.length) });
    } else {
      if (depth === 0) {
        name = m.at(2);
        start = inner.lastIndexOf("\n", m.index) + 1;
        if (selfClose) {
          list.push({ name: name, text: inner.slice(start, m.index + full.length) });
          continue;
        }
      }
      if (!selfClose) depth++;
    }
  }
  return list;
}

function wrapTag(tag, items) {
  if (items.length === 0) return "";
  let sb = "\t" + LT + tag + GT + "\n";
  for (let i = 0; i < items.length; i++) sb += items.at(i) + "\n";
  sb += "\t" + LT + "/" + tag + GT + "\n";
  return sb;
}

function regroupEvents(xml, skipped) {
  const openTag = "\n\t" + LT + "Events" + GT;
  const closeTag = "\n\t" + LT + "/Events" + GT;
  const ev = xml.indexOf(openTag);
  if (ev < 0) return xml;
  const openEnd = ev + openTag.length;
  const close = xml.indexOf(closeTag, openEnd);
  if (close < 0) return xml;
  const inner = xml.slice(openEnd, close);
  const tert = new Array(), force = new Array(), sec = new Array(), keep = new Array();
  const children = splitChildren(inner);
  for (let i = 0; i < children.length; i++) {
    const ch = children.at(i);
    if (ch.name === "TertiaryBehaviour") tert.push(ch.text);
    else if (ch.name === "ForceEvent") force.push(ch.text);
    else if (ch.name === "SecondaryBehaviour") {
      const bm = ch.text.match(/behaviourName="([^"]*)"/);
      skipped.push(bm ? bm.at(1) : "unknown behaviour");
    } else keep.push(ch.text);
  }
  if (tert.length === 0 && force.length === 0 && skipped.length === 0) return xml;
  let tail = xml.slice(close + closeTag.length);
  let sb = xml.slice(0, ev + 1);
  sb += wrapTag("ForceEvents", force);
  sb += wrapTag("TertiaryBehaviours", tert);
  sb += wrapTag("SecondaryBehaviours", sec);
  if (keep.length > 0) {
    sb += "\t" + LT + "Events" + GT + "\n";
    for (let i = 0; i < keep.length; i++) sb += keep.at(i) + "\n";
    sb += "\t" + LT + "/Events" + GT;
  } else if (tail.startsWith("\n")) {
    tail = tail.slice(1);
  }
  sb += tail;
  return sb;
}

function decFloat(hex) {
  const u = parseInt(hex, 16) >>> 0;
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, u, false);
  const f = new DataView(buf).getFloat32(0, false);
  if (Number.isNaN(f)) return "NaN";
  if (f === Infinity) return "Infinity";
  if (f === -Infinity) return "-Infinity";
  let s = f.toFixed(6);
  if ((u & 0x80000000) !== 0 && !s.startsWith("-")) s = "-" + s;
s = s.replace(/0+$/, "");
return s.endsWith(".") ? s + "0" : s;
}
function addDecimals(xml) {
return xml.replace(/b([xyz])="([0-9a-fA-F]{8})"(?! [xyz]=")/g, function(_, c, h) {
return "b" + c + '="' + h + '" ' + c + '="' + decFloat(h) + '"';
});
}
async function convertFile(file) {
const dotIdx = file.name.lastIndexOf(".");
const baseName = dotIdx >= 0 ? file.name.slice(0, dotIdx) : file.name;
const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
const data = new Uint8Array(await file.arrayBuffer());
const notes = new Array(), skipped = new Array();
let output, newExt, x;
if (ext === ".elp") {
x = poseHeader(stripDecimals(await readLE(data)), "17", PRO_BUILD);
output = await writePro(x);
newExt = ".nma";
} else if (ext === ".nma") {
x = poseHeader(addDecimals(await readPro(data)), "18", LE_BUILD);
output = await writeLE(x);
newExt = ".elp";
} else if (ext === ".els") {
x = sceneHeader((await readLE(data)).replace(/\r\n/g, "\n"), "17", PRO_BUILD);
const ioRe = new RegExp("[ \t]" + LT + "IOSessions" + GT + "[\s\S]?" + LT + "/IOSessions" + GT + "\n", "g");
x = x.replace(ioRe, "");
x = regroupEvents(stripDecimals(x), skipped);
output = await writePro(x);
newExt = ".ens";
} else if (ext === ".ens") {
x = sceneHeader((await readPro(data)).replace(/\r\n/g, "\n"), "17", LE_BUILD);
output = await writeLE(x);
newExt = ".els";
} else if (ext === ".nmc") {
output = await writeLE(charHeader(await readPro(data), "17", LE_BUILD));
newExt = ".elc";
} else if (ext === ".elc") {
x = stripDecimals(await readLE(data));
if (x.includes('typeName="skeletalCharacter2.7"')) {
x = charDowngrade(x);
notes.push("2.7 character converted to 2.5 type (a character saved in 2.5.2 is more reliable)");
}
output = await writePro(charHeader(x, "17", PRO_BUILD));
newExt = ".nmc";
} else if (ext === ".nmb") {
if (tailIs(data, SIG_LE)) output = await writePro(await readLE(data));
else if (tailIs(data, SIG_PRO)) output = await writeLE(await readPro(data));
else throw new Error("not a recognised Endorphin behaviour file");
newExt = ".nmb";
} else {
throw new Error("unsupported file type " + ext);
}
return { outName: baseName + newExt, bytes: output, notes: notes, skipped: skipped };
}
const dropZone = document.getElementById("dropZone");
const fileInput = document.getElementById("fileInput");
const results = document.getElementById("results");
const downloadAllBtn = document.getElementById("downloadAllBtn");
let completedFiles = new Array();
dropZone.addEventListener("dragover", e => { e.preventDefault(); dropZone.classList.add("dragover"); });
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", e => {
e.preventDefault();
dropZone.classList.remove("dragover");
handleFiles(e.dataTransfer.files);
});
fileInput.addEventListener("change", e => handleFiles(e.target.files));
function makeDiv(cls, txt) {
const el = document.createElement("div");
el.className = cls;
if (txt !== undefined) el.textContent = txt;
return el;
}
function triggerDownload(url, filename) {
const a = document.createElement("a");
a.href = url;
a.download = filename;
document.body.appendChild(a);
a.click();
document.body.removeChild(a);
}
async function handleFiles(fileList) {
if (!fileList.length) return;
results.innerHTML = "";
completedFiles = new Array();
downloadAllBtn.style.display = "none";
for (let i = 0; i < fileList.length; i++) {
const file = fileList.item(i);
const item = makeDiv("item");
const info = makeDiv("item-info");
item.appendChild(info);
try {
const res = await convertFile(file);
const url = URL.createObjectURL(new Blob(Array.of(res.bytes), { type: "application/octet-stream" }));
completedFiles.push({ name: res.outName, url: url });
info.appendChild(makeDiv("item-name", file.name + " → " + res.outName));
info.appendChild(makeDiv("item-meta", "Converted & downloaded (" + res.bytes.length.toLocaleString() + " bytes)"));
for (let n = 0; n < res.notes.length; n++) {
info.appendChild(makeDiv("item-warn", "Note: " + res.notes.at(n)));
}
for (let s = 0; s < res.skipped.length; s++) {
info.appendChild(makeDiv("item-warn", "Skipped 2.7.1 behaviour: " + res.skipped.at(s)));
}
const dlBtn = document.createElement("a");
dlBtn.className = "btn";
dlBtn.href = url;
dlBtn.download = res.outName;
dlBtn.textContent = "Download " + res.outName.slice(res.outName.lastIndexOf("."));
item.appendChild(dlBtn);
setTimeout(() => triggerDownload(url, res.outName), i * 150);
} catch (err) {
info.appendChild(makeDiv("item-name", file.name));
info.appendChild(makeDiv("item-err", err.message));
}
results.appendChild(item);
}
if (completedFiles.length > 1) {
downloadAllBtn.style.display = "block";
}
}
downloadAllBtn.addEventListener("click", () => {
completedFiles.forEach((f, idx) => {
setTimeout(() => triggerDownload(f.url, f.name), idx * 150);
});
});