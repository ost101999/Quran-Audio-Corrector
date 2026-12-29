const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, PDFDict, PDFName, PDFArray, PDFNumber, PDFString } = require('pdf-lib');
const {
    collectOutlineNodes,
    collectOutlineNodesFromRoot,
    renameDefaultPageTitle,
    updateBookmarkTargetInPdfBytes,
    writeFileAtomicallyWithRetry,
} = require('../core/pdf-bookmark-editor');

async function buildSamplePdfWithOutlines(pageCount = 605) {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) {
        doc.addPage([400, 600]);
    }
    const ctx = doc.context;

    const bm0Dict = ctx.obj({
        Title: PDFString.of('Section'),
        A: ctx.obj({
            S: PDFName.of('GoTo'),
            D: ctx.obj([doc.getPage(5).ref, PDFName.of('XYZ'), 72, 664.2, 0]),
        }),
    });
    const bm0Ref = ctx.register(bm0Dict);

    const bmChildDict = ctx.obj({
        Title: PDFString.of('Child'),
        Parent: bm0Ref,
        Dest: ctx.obj([doc.getPage(10).ref, PDFName.of('Fit')]),
    });
    const bmChildRef = ctx.register(bmChildDict);

    const bmNoDestDict = ctx.obj({
        Title: PDFString.of('Blank'),
    });
    const bmNoDestRef = ctx.register(bmNoDestDict);

    bm0Dict.set(PDFName.of('First'), bmChildRef);
    bm0Dict.set(PDFName.of('Last'), bmChildRef);
    bm0Dict.set(PDFName.of('Count'), PDFNumber.of(1));

    bm0Dict.set(PDFName.of('Next'), bmNoDestRef);
    bmNoDestDict.set(PDFName.of('Prev'), bm0Ref);

    const outlinesDict = ctx.obj({
        Type: PDFName.of('Outlines'),
        First: bm0Ref,
        Last: bmNoDestRef,
        Count: 3,
    });
    const outlinesRef = ctx.register(outlinesDict);
    bm0Dict.set(PDFName.of('Parent'), outlinesRef);
    bmNoDestDict.set(PDFName.of('Parent'), outlinesRef);
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

    return doc.save();
}

function getNodePageIndex(doc, node) {
    const ctx = doc.context;
    const action = node.dict.lookupMaybe(PDFName.of('A'), PDFDict);
    const destObj = action ? action.get(PDFName.of('D')) : node.dict.get(PDFName.of('Dest'));
    const destArr = ctx.lookupMaybe(destObj, PDFArray);
    if (!destArr) return -1;
    const targetRef = destArr.get(0);
    return doc.getPages().findIndex((p) => p.ref.toString() === targetRef.toString());
}

test('updates GoTo action bookmark for 605-page PDF with +1 offset mapping', async () => {
    const bytes = await buildSamplePdfWithOutlines(605);
    const res = await updateBookmarkTargetInPdfBytes(bytes, {
        outlineIndex: 0,
        expectedTitle: 'Section',
        targetStdPage: 42,
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdPage, 42);
    assert.equal(res.pdfPage, 43); // 605-page Mushaf has 1 extra cover page

    const reloaded = await PDFDocument.load(res.updatedBytes);
    const nodes = collectOutlineNodes(reloaded);
    assert.equal(nodes.length, 3);
    assert.equal(getNodePageIndex(reloaded, nodes[0]), 42); // 0-indexed pdfPage 43
    assert.equal(getNodePageIndex(reloaded, nodes[1]), 10); // child untouched
});

test('updates nested direct Dest bookmark and bookmark without existing destination', async () => {
    const bytes = await buildSamplePdfWithOutlines(604);
    const res1 = await updateBookmarkTargetInPdfBytes(bytes, {
        outlineIndex: 1,
        expectedTitle: 'Child',
        targetStdPage: 100,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.pdfPage, 100);

    const res2 = await updateBookmarkTargetInPdfBytes(res1.updatedBytes, {
        outlineIndex: 2,
        expectedTitle: 'Blank',
        targetStdPage: 250,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.pdfPage, 250);

    const reloaded = await PDFDocument.load(res2.updatedBytes);
    const nodes = collectOutlineNodes(reloaded);
    assert.equal(getNodePageIndex(reloaded, nodes[1]), 99);
    assert.equal(getNodePageIndex(reloaded, nodes[2]), 249);
});

test('auto-renames default page labels and preserves custom bookmark titles', async () => {
    assert.deepEqual(renameDefaultPageTitle('Page 600', 5, 5), { changed: true, title: 'Page 5' });
    assert.deepEqual(renameDefaultPageTitle('page 12', 33, 33), { changed: true, title: 'page 33' });
    assert.deepEqual(renameDefaultPageTitle('صفحة ٦٠٠', 5, 5), { changed: true, title: 'صفحة ٥' });
    assert.deepEqual(renameDefaultPageTitle('ص 20', 44, 44), { changed: true, title: 'ص 44' });
    assert.deepEqual(renameDefaultPageTitle('الحفظ الجديد', 5, 5), { changed: false, title: 'الحفظ الجديد' });

    const doc = await PDFDocument.create();
    for (let i = 0; i < 620; i++) doc.addPage([400, 600]);
    const ctx = doc.context;
    const bmDict = ctx.obj({
        Title: PDFString.of('Page 600'),
        A: ctx.obj({
            S: PDFName.of('GoTo'),
            D: ctx.obj([doc.getPage(599).ref, PDFName.of('XYZ'), 0, 0, 0]),
        }),
    });
    const bmRef = ctx.register(bmDict);
    const outlinesRef = ctx.register(ctx.obj({
        Type: PDFName.of('Outlines'),
        First: bmRef,
        Last: bmRef,
        Count: PDFNumber.of(1),
    }));
    bmDict.set(PDFName.of('Parent'), outlinesRef);
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

    const moved = await updateBookmarkTargetInPdfBytes(await doc.save(), {
        outlineIndex: 0,
        expectedTitle: 'Page 600',
        targetStdPage: 5,
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.title, 'Page 5');
    assert.equal(moved.titleChanged, true);

    const renamed = await updateBookmarkTargetInPdfBytes(moved.updatedBytes, {
        outlineIndex: 0,
        expectedTitle: 'Page 5',
        newTitle: 'مراجعة سورة البقرة',
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.title, 'مراجعة سورة البقرة');
    assert.equal(renamed.titleChanged, true);

    const reloaded = await PDFDocument.load(renamed.updatedBytes);
    const nodes = collectOutlineNodes(reloaded);
    assert.equal(nodes[0].title, 'مراجعة سورة البقرة');
    assert.equal(getNodePageIndex(reloaded, nodes[0]), 4);
});

test('updates both Outlines and Xodo pdftronUserBookmarks trees together', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 620; i++) doc.addPage([400, 600]);
    const ctx = doc.context;

    // Outlines entry
    const oItem = ctx.obj({
        Title: PDFString.of('Page 600'),
        A: ctx.obj({
            S: PDFName.of('GoTo'),
            D: ctx.obj([doc.getPage(599).ref, PDFName.of('XYZ'), 0, 0, 0]),
        }),
    });
    const oItemRef = ctx.register(oItem);
    const outlinesRef = ctx.register(ctx.obj({
        Type: PDFName.of('Outlines'),
        First: oItemRef,
        Last: oItemRef,
        Count: PDFNumber.of(1),
    }));
    oItem.set(PDFName.of('Parent'), outlinesRef);
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

    // Xodo /pdftronUserBookmarks entry (matching real Xodo format)
    const uDestRef = ctx.register(ctx.obj([doc.getPage(599).ref, PDFName.of('Fit')]));
    const uActionRef = ctx.register(ctx.obj({ S: PDFName.of('GoTo'), D: uDestRef }));
    const uItem = ctx.obj({
        Title: PDFString.of('Page 600'),
        A: uActionRef,
    });
    const uItemRef = ctx.register(uItem);
    const ubRef = ctx.register(ctx.obj({
        Title: PDFString.of('pdftronUserBookmarks'),
        First: uItemRef,
        Last: uItemRef,
        Count: PDFNumber.of(1),
    }));
    uItem.set(PDFName.of('Parent'), ubRef);
    doc.catalog.set(PDFName.of('pdftronUserBookmarks'), ubRef);

    const moved = await updateBookmarkTargetInPdfBytes(await doc.save(), {
        outlineIndex: 0,
        expectedTitle: 'Page 600',
        targetStdPage: 3,
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.title, 'Page 3');
    assert.equal(moved.xodoUserBookmarksUpdated, 1);

    const reloaded = await PDFDocument.load(moved.updatedBytes);
    const outlineNodes = collectOutlineNodes(reloaded);
    const userNodes = collectOutlineNodesFromRoot(reloaded, 'pdftronUserBookmarks');
    assert.equal(outlineNodes[0].title, 'Page 3');
    assert.equal(getNodePageIndex(reloaded, outlineNodes[0]), 2);
    assert.equal(userNodes[0].title, 'Page 3');
    assert.equal(getNodePageIndex(reloaded, userNodes[0]), 2);
});

test('writeFileAtomicallyWithRetry writes verified bytes cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-write-test-'));
    const target = path.join(dir, 'sample.pdf');
    try {
        fs.writeFileSync(target, Buffer.from('original-data'));
        const nextBytes = Buffer.from('updated-pdf-data-123456');
        const info = writeFileAtomicallyWithRetry(target, nextBytes);
        assert.equal(info.ok, true);
        assert.equal(info.size, nextBytes.length);
        assert.deepEqual(fs.readFileSync(target), nextBytes);
        assert.deepEqual(fs.readdirSync(dir), ['sample.pdf']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
