const test = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFName, PDFArray, PDFDict } = require('pdf-lib');
const { addCustomAnnotationsToPdfBytes } = require('../core/pdf-custom-annotator');

test('adds opaque white box, yellow marker, and blue marker preserving existing annotations', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 605; i++) {
        doc.addPage([400, 600]);
    }
    // Pre-existing annotation on stdPage 5 (pdfPage 6 -> index 5)
    const existingRef = doc.context.register(doc.context.obj({
        Type: PDFName.of('Annot'),
        Subtype: PDFName.of('Text'),
        Rect: doc.context.obj([10, 10, 30, 30]),
    }));
    doc.getPage(5).node.set(PDFName.of('Annots'), doc.context.obj([existingRef]));

    const res = await addCustomAnnotationsToPdfBytes(await doc.save(), [
        { stdPage: 5, tool: 'white-box', nx1: 0.1, ny1: 0.5, nx2: 0.9, ny2: 1.0 },
        { stdPage: 5, tool: 'yellow-marker', nx1: 0.2, ny1: 0.2, nx2: 0.8, ny2: 0.25 },
        { stdPage: 5, tool: 'blue-marker', nx1: 0.15, ny1: 0.3, nx2: 0.6, ny2: 0.35 },
    ]);

    assert.equal(res.ok, true);
    assert.equal(res.written, 3);

    const reloaded = await PDFDocument.load(res.updatedBytes);
    const page = reloaded.getPage(5); // 605-page Mushaf maps stdPage 5 -> index 5 (pdfPage 6)
    const annots = page.node.lookup(PDFName.of('Annots'), PDFArray);
    assert.equal(annots.size(), 4); // 1 existing + 3 new

    const subtypes = [];
    for (let i = 0; i < annots.size(); i++) {
        const d = reloaded.context.lookupMaybe(annots.get(i), PDFDict);
        subtypes.push(d.get(PDFName.of('Subtype')).toString());
    }
    assert.deepEqual(subtypes, ['/Text', '/Square', '/Highlight', '/Highlight']);

    // Verify white box covers bottom half [40, 0, 360, 300] with zero border/stroke
    const whiteBox = reloaded.context.lookupMaybe(annots.get(1), PDFDict);
    const rectArr = whiteBox.lookup(PDFName.of('Rect'), PDFArray);
    assert.equal(rectArr.get(0).asNumber(), 40);
    assert.equal(rectArr.get(1).asNumber(), 0);
    assert.equal(rectArr.get(2).asNumber(), 360);
    assert.equal(rectArr.get(3).asNumber(), 300);
    const borderArr = whiteBox.lookup(PDFName.of('Border'), PDFArray);
    assert.equal(borderArr.get(2).asNumber(), 0);
    const bsDict = whiteBox.lookupMaybe(PDFName.of('BS'), PDFDict);
    assert.equal(bsDict.get(PDFName.of('W')).asNumber(), 0);
    assert.ok(whiteBox.get(PDFName.of('AP')));

    // Verify yellow marker has feathered multi-layer appearance stream
    const yellowMarker = reloaded.context.lookupMaybe(annots.get(2), PDFDict);
    assert.ok(yellowMarker.get(PDFName.of('AP')));
    assert.ok(yellowMarker.get(PDFName.of('QuadPoints')));
});

test('ignores zero-size accidental clicks without modifying PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    const res = await addCustomAnnotationsToPdfBytes(await doc.save(), [
        { stdPage: 1, tool: 'white-box', nx1: 0.5, ny1: 0.5, nx2: 0.501, ny2: 0.501 },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.written, 0);
    assert.equal(res.updatedBytes, null);
});
