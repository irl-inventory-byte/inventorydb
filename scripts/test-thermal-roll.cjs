// node --import tsx scripts/test-thermal-roll.cjs — no printer or inventory access
const assert = require("node:assert/strict");
const { window } = new (require("jsdom").JSDOM)("<main></main>", {
  url: "https://example.invalid/",
});
const { document } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
require.extensions[".css"] = () => {};
const { act, createElement: h } = require("react");
const root = require("react-dom/client").createRoot(document.querySelector("main"));
const path = "../src/app/qc/labels/";
require.cache[require.resolve(path + "actions")] = { exports: {} };
require.cache[require.resolve(path + "ReceiptTracker")] = { exports: { ReceiptTracker: () => null } };
require.cache[require.resolve("next/link")] = { exports: ({ children }) => children };
const { LabelStation } = require(path + "LabelStation");
const { LabelArtwork } = require(path + "LabelArtwork");
const { printRun, thermalSetup } = require(path + "print");
const { printThermalRoll, thermalPng } = require(path + "thermal");
const get = selector => document.querySelector(selector);
const click = selector => act(async () => get(selector).click());
const edit = (key, value) => act(async () => {
  const field = get(`.qh-calibrate input[name="${key}"]`);
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(field, String(value));
  field.dispatchEvent(new window.Event("input", {bubbles: true}));
});
const station = key => h(LabelStation, {
  key, initial: [], staff: [], officers: [], hubs: [], role: "admin", readOnly: false,
  person: "", home: "", stamp: Date.now(),
});

(async () => {
  await act(async () => root.render(station(1)));
  assert.equal(get(".qh-paper-mode [aria-pressed=true]").textContent, "Thermal roll");
  assert.equal(get(".qh-stage svg").getAttribute("viewBox"), "0 0 500 250");
  assert.match(get(".qh-stage svg g").getAttribute("transform"), /rotate\(0\)/);
  assert.equal(document.querySelectorAll(".qh-stage .qh-thermal-strip > svg").length, 1);
  assert.equal(get(".qh-stage svg svg").getAttribute("width"), "450");
  assert.equal(get(".qh-stage svg svg").getAttribute("x"), "-225");
  assert.equal(get(".qh-stage svg text").textContent, "IC-___");
  assert.match(get(".qh-stage svg").textContent, /QC PENDINGPRINTED ON/);
  assert(!get("#qh-size"));
  await click(".qh-stock button");
  const position = '[aria-label="Label position"]';
  assert.equal(get(position+' [aria-pressed=true]').textContent, "Raised");
  // First and last ink stay in the top 16.25 mm, leaving room for late feed.
  const raised = get(".qh-stage svg svg");
  assert.equal(125 + Number(raised.getAttribute("y")), 7.5);
  assert.equal(125 + Number(raised.getAttribute("y")) + Number(raised.getAttribute("height")), 162.5);
  await click(position+" button:last-child");
  assert.equal(get(".qh-stage svg svg").getAttribute("y"), "-110");
  await click(position+" button:first-child");
  await click(".qh-align button:first-child");
  assert.equal(get('.qh-calibrate input[name="left"]').value, "-1");
  assert.equal(get(".qh-stage svg svg").getAttribute("x"), "-235");
  assert.equal(get(".qh-stage svg svg").getAttribute("width"), "450");
  assert.match(get(".qh-stock").textContent, /1 mm left/);
  await click(".qh-print-tools button:last-child");
  assert.equal(get("dialog .qh-sticker svg").getAttribute("x"), "-235");
  await click('dialog [aria-label="Close"]');
  await click(".qh-align button:nth-child(2)");
  assert.equal(get(".qh-stage svg svg").getAttribute("x"), "-225");
  await click(".qh-align button:last-child");
  assert.equal(get(".qh-stage svg svg").getAttribute("x"), "-215");
  await edit("w", "");
  await edit("w", 4);
  assert(!get(".qh-calibrate").checkValidity());
  await edit("w", 40);
  await edit("h", 30);
  await edit("gap", 2);
  await edit("left", -1.5);
  await edit("top", 1);
  await edit("scale", 80);
  assert.equal(get(".qh-stage svg").getAttribute("viewBox"), "0 0 400 300");
  assert.equal(get(".qh-stage svg svg").getAttribute("x"), "-155");
  assert.equal(get(".qh-stage svg svg").getAttribute("y"), "-98");
  assert.equal(get(".qh-stage .qh-roll").style.getPropertyValue("--roll-gap"), "5%");
  await act(async () => {
    const rotate = get(".qh-calibrate select");
    rotate.value = "90";
    rotate.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(get(".qh-stage svg").getAttribute("viewBox"), "0 0 300 400");
  assert.match(get(".qh-stage svg g").getAttribute("transform"), /rotate\(90\)/);
  await click(".qh-calibrate button[type=submit]");
  assert(!get(".qh-calibrate"));
  assert.equal(get(".qh-stock b").textContent, "30 × 40 mm");
  await act(async () => root.render(station(2)));
  assert.equal(get(".qh-stock b").textContent, "30 × 40 mm");
  await click(".qh-stock button");
  await click(".qh-calibrate-actions button[type=button]");
  assert.equal(get(".qh-stock b").textContent, "50 × 25 mm");
  await click(".qh-stock button");
  assert.equal(get(".qh-stock b").textContent, "30 × 40 mm");
  await click(".qh-print-tools button:last-child");
  assert.match(get("dialog .qh-printer-guide").textContent, /30 mm across × 40 mm along the roll, 2 mm gap/);
  assert.equal(get("dialog .qh-sticker").getAttribute("viewBox"), "0 0 300 400");
  assert.equal(get("dialog .qh-sticker svg").getAttribute("x"), "-130");
  assert.equal(get("dialog .qh-sticker svg").getAttribute("y"), "-93");
  await click('dialog [aria-label="Close"]');
  await click(".qh-stock button");
  await click(".qh-calibrate-actions button[type=button]");
  await click(".qh-calibrate button[type=submit]");
  assert.equal(get(".qh-stock b").textContent, "50 × 25 mm");
  await click(".qh-paper-mode button:last-child");
  assert(!get(".qh-thermal-strip"));
  await click('[aria-label="Swap width and height"]');
  assert.equal(get(".qh-stage svg").getAttribute("viewBox"), "0 0 250 500");
  await click(".qh-paper-mode button:first-child");
  await click(".qh-print-tools button:last-child");
  assert.equal(get("dialog .qh-primary").textContent, "Print 1 label");
  assert.equal(get("dialog .qh-sticker").getAttribute("viewBox"), "0 0 500 250");
  assert.equal(get("dialog .qh-thermal-strip svg svg").getAttribute("width"), "450");
  assert.match(get("dialog .qh-sticker").textContent, /TEST ONLY/);
  assert.match(get("dialog .qh-printer-guide").textContent, /50 × 25 mm/);
  // Stand in for the browser's image decoder and print dialog.
  const originalAppend = document.body.append.bind(document.body);
  const printed = [];
  let width = 50, height = 25;
  document.body.append = frame => {
    originalAppend(frame);
    if (frame.tagName !== "IFRAME") return;
    const win = frame.contentWindow;
    win.HTMLImageElement.prototype.decode = async function () { this.dataset.ready = "yes"; };
    win.focus = () => {};
    win.print = () => {
      const doc = win.document;
      assert(doc.querySelector("style").textContent.includes(`@page { size: ${width}mm ${height}mm; margin: 0; page-orientation: upright;`));
      assert(doc.querySelector("style").textContent.includes(`width: ${width}mm; max-width: 100%; margin: 0; height: ${height - .5}mm`));
      assert.equal(doc.querySelector("section").style.margin, "");
      assert.equal(win.getComputedStyle(doc.querySelector("section")).marginLeft, "0px");
      assert.equal(win.getComputedStyle(doc.querySelector("img")).left, "0px");
      assert(doc.querySelector("style").textContent.includes(`width: 100%; height: auto; aspect-ratio: ${width / height} / 1`));
      assert.equal(doc.title, "\u200B");
      assert.match(doc.querySelector("style").textContent, /section \+ section \{ break-before: page/);
      const images = Array.from(doc.querySelectorAll("section > img"));
      assert.equal(doc.querySelectorAll("section").length, images.length);
      for (const img of images) {
        assert.equal(img.parentElement.childElementCount, 1);
        assert.equal(win.getComputedStyle(img.parentElement).display, "block");
      }
      assert.ok(images.every(image => image.dataset.ready === "yes"));
      printed.push(images.map(image => image.src));
      win.dispatchEvent(new win.Event("afterprint"));
    };
  };
  // Exercise the real test button through to the print frame, stubbing only
  // the logo request and browser rasterization APIs that jsdom lacks.
  globalThis.fetch = async () => ({ ok: true, text: async () => "<svg/>" });
  globalThis.XMLSerializer = window.XMLSerializer;
  const rendered = [];
  globalThis.Image = class { async decode() { rendered.push(decodeURIComponent(this.src.split(",")[1])); } };
  const sharp = require("sharp");
  const source = sharp({ create: { width: 800, height: 400, channels: 3, background: "white" } });
  let original = await source.withMetadata({density:96}).png().toBuffer();
  let raster;
  window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  window.HTMLCanvasElement.prototype.toBlob = function (encode) {
    raster = [this.width, this.height];
    encode(new Blob([original], { type: "image/png" }));
  };
  await click("dialog .qh-primary");
  assert.deepEqual(raster, [800, 400]);
  assert.equal(get("dialog .qh-primary").textContent, "Print 1 label");
  let downloaded, filename;
  window.HTMLAnchorElement.prototype.click = function () {
    filename = this.download;
    downloaded = require("node:buffer").resolveObjectURL(this.href);
  };
  await click(".qh-save-label");
  assert.equal(filename, "IC-TEST-50x25mm.png");
  assert.equal(printed.length, 1);
  for (const image of [downloaded, await thermalPng(new Blob([await source.clone().withMetadata({density:72}).png().toBuffer()]))]) {
    const bytes = Buffer.from(await image.arrayBuffer());
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.width, 800);
    assert.equal(meta.height, 400);
    assert.equal(meta.density, 406);
    const pos = bytes.indexOf("pHYs");
    assert.equal(pos, bytes.lastIndexOf("pHYs"));
    assert.equal(bytes.readUInt32BE(pos+4), 16000);
    assert.equal(bytes.readUInt32BE(pos+8), 16000);
    assert.equal(bytes.readUInt32BE(pos+13), require("node:zlib").crc32(bytes.subarray(pos,pos+13)));
  }
  await assert.rejects(thermalPng(new Blob(["not a png"])), /Expected/);
  const render = async i => new Blob([String(i)], {type: "image/png"});
  await printThermalRoll([2, 1], render);
  assert.deepEqual(printed.map(run => run.length), [1, 3]);
  assert.equal(printed[1][0], printed[1][1]);
  assert.notEqual(printed[1][0], printed[1][2]);
  await assert.rejects(printThermalRoll([1, 1], async i => {
    if (i) throw Error("failed render");
    return render(i);
  }), /failed render/);
  assert.equal(printed.length, 2);
  assert(!get("iframe"));
  // The print dialog mounts hidden. A long name must fit above the badge even
  // when the browser can't measure SVG text until after the dialog opens.
  const fixture = document.createElement("section");
  fixture.className = "qh-sheet";
  const sample = require("react-dom/client").createRoot(fixture);
  const sender = "FO - Sample Operator With A Long Family Name";
  const city = "Bangalore North Hub";
  const stamp = "31 Dec 2026, 02:58 PM";
  const context = window.HTMLCanvasElement.prototype.getContext;
  window.SVGElement.prototype.getComputedTextLength = () => 0;
  window.HTMLCanvasElement.prototype.getContext = () => ({
    measureText(value) { return {width: value.length * parseFloat(this.font.split(" ")[1]) * 0.8}; },
  });
  await act(async () => sample.render(h(LabelArtwork, {
    setup:thermalSetup, thermal:true, ic:"IC-12345678", badge:"QC PASSED", cycle:"qc-im",
    sender, city, reason:"", stamp,
  })));
  const values = Array.from(fixture.querySelectorAll("text"));
  assert.equal(values.map(v => v.textContent).join(""), `IC-12345678${sender}${city}QC PASSEDPRINTED ON${stamp} IST`);
  const badge = fixture.querySelector("rect");
  const attr = (node, key) => Number(node.getAttribute(key));
  const textWidth = node => 0.8 * node.textContent.length * attr(node, "font-size");
  assert.equal(values.length, 8);
  assert(textWidth(values[0]) <= 278);
  for (const line of values.slice(1,3)) {
    assert(attr(line,"y") + attr(line,"font-size") * .25 < attr(badge,"y"));
    assert(textWidth(line) <= 458);
  }
  for (const line of values.slice(3,5))
    assert(attr(line,"x") + textWidth(line) < attr(badge,"x"));
  assert(textWidth(values.at(-1)) <= 332);
  await act(async () => sample.unmount());
  delete window.SVGElement.prototype.getComputedTextLength;
  window.HTMLCanvasElement.prototype.getContext = context;
  // Multiple copies, multiple different stickers and a selected reprint
  // must use the same roll-native path. PDF is only an explicit download.
  await printRun(thermalSetup,[3],false,true);
  assert.equal(printed.at(-1).length, 3);
  assert.equal(new Set(printed.at(-1)).size, 1);
  await click('dialog [aria-label="Close"]');
  await click(".qh-test-roll");
  assert.equal(document.querySelectorAll("dialog .qh-roll-list figure").length,3);
  assert.equal(get("dialog .qh-primary").textContent,"Print 3 labels");
  await click("dialog .qh-primary");
  assert.equal(new Set(printed.at(-1)).size, 3);
  for (const [i,svg] of rendered.slice(-3).entries()) {
    assert(svg.includes(`Sticker ${i + 1} of 3`));
    assert(svg.includes("PRINTED ON"));
    assert(svg.includes("rotate(0)"));
    assert(svg.includes('viewBox="0 0 500 250"'));
  }
  await click("dialog figure:nth-child(2) .qh-single-label");
  assert.equal(printed.at(-1).length, 1);
  assert(rendered.at(-1).includes("Sticker 2 of 3"));
  await click(".qh-print-footer button:nth-child(2)");
  assert.equal(filename, "QC-labels.pdf");
  const pages = (await require("pdf-lib").PDFDocument.load(await downloaded.arrayBuffer())).getPages();
  assert.equal(pages.length, 3);
  for (const p of pages) {
    assert.deepEqual([p.getWidth(),p.getHeight()].map(pt => Math.round(pt * 25.4 / 72)), [50,25]);
    assert.equal(p.getRotation().angle,0);
  }
  await click('dialog [aria-label="Close"]');
  await click(".qh-stock button");
  width = 44;
  height = 22;
  await edit("w", width);
  await edit("h", height);
  await edit("gap", 4);
  await click(".qh-calibrate button[type=submit]");
  original = await source.clone().resize(704,352).png().toBuffer();
  await click(".qh-print-tools button:last-child");
  await click("dialog .qh-primary");
  assert.deepEqual(printed.map(run => run.length), [1,3,3,3,1,1]);
  assert.deepEqual(raster, [704,352]);
  await click(".qh-save-label");
  assert.equal(filename, "IC-TEST-44x22mm.png");
  const png = await sharp(Buffer.from(await downloaded.arrayBuffer())).metadata();
  assert.deepEqual([png.width,png.height,png.density], [704,352,406]);
  await click(".qh-print-footer button:nth-child(2)");
  assert.equal(filename, "QC-labels.pdf");
  const pdf = await require("pdf-lib").PDFDocument.load(await downloaded.arrayBuffer());
  assert.equal(pdf.getPageCount(), 1);
  const page = pdf.getPage(0);
  assert.deepEqual([page.getWidth(), page.getHeight()].map(pt => Math.round(pt * 25.4 / 72)), [44,22]);
  window.localStorage.setItem("qc.thermal-roll.v1", '{"feed":"0","w":"invalid"}');
  await act(async () => root.render(station(3)));
  assert.equal(get(".qh-stock b").textContent, "50 × 25 mm");
  await act(async () => root.unmount());
  window.close();
  console.log("Thermal editing, save/reload, reset, rotation, offsets, single and bulk print, PDF and PNG sizes passed");
})().catch(error => { console.error(error); process.exit(1); });
