const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, PDFName, PDFString, rgb } = require('pdf-lib');

const quranPages = require('../core/quran-pages.json');
const {
  computeWordPageLocation,
  writeMistakesToPdf,
} = require('../core/pdf-mistake-writer');
const {
  extractPdfAnnotations,
  matchClipsToAnnotations,
} = require('../core/annotation-matcher');

let trackerModPromise = null;
function loadTrackerMod() {
  if (!trackerModPromise) trackerModPromise = import('../core/quran-tracker-engine.mjs');
  return trackerModPromise;
}

let cachedIndex = null;
async function getWordIndex() {
  if (!cachedIndex) {
    const mod = await loadTrackerMod();
    cachedIndex = mod.buildQuranWordIndex(quranPages);
  }
  return cachedIndex;
}

test('normalizeArabicToken and toPhoneticSkeleton unify Uthmani forms without masking memorization mistakes', async () => {
  const { normalizeArabicToken, toPhoneticSkeleton, expandSpokenTokens } = await loadTrackerMod();

  assert.equal(
    toPhoneticSkeleton(normalizeArabicToken('ٱلصَّلَوٰةَ')),
    toPhoneticSkeleton(normalizeArabicToken('الصلاة'))
  );
  assert.equal(
    toPhoneticSkeleton(normalizeArabicToken('ٱلرَّحْمَٰنِ')),
    toPhoneticSkeleton(normalizeArabicToken('الرحمن'))
  );
  assert.equal(
    toPhoneticSkeleton(normalizeArabicToken('مَٰلِكِ')),
    toPhoneticSkeleton(normalizeArabicToken('مالك'))
  );
  assert.equal(
    toPhoneticSkeleton(normalizeArabicToken('ذَٰلِكَ')),
    toPhoneticSkeleton(normalizeArabicToken('ذلك'))
  );
  assert.equal(
    normalizeArabicToken('رَحْمَتَ'),
    normalizeArabicToken('رحمة')
  );

  // Prefix/suffix memorization distinctions must remain strictly different
  assert.notEqual(
    toPhoneticSkeleton(normalizeArabicToken('يعملون')),
    toPhoneticSkeleton(normalizeArabicToken('تعملون'))
  );
  assert.notEqual(
    toPhoneticSkeleton(normalizeArabicToken('لهم')),
    toPhoneticSkeleton(normalizeArabicToken('لكم'))
  );

  // Muqattaat split and Uthmani <-> standard-Arabic compound unification
  assert.deepEqual(expandSpokenTokens('الم'), ['الف', 'لام', 'ميم']);
  assert.deepEqual(expandSpokenTokens('يَٰٓأَيُّهَا'), ['يايها']);
  assert.deepEqual(expandSpokenTokens('يا أيها'), ['يايها']);
});

test('QuranTrackerSession auto-detects location, ignores natural repetition, and catches skips & wrong words', async () => {
  const { QuranTrackerSession } = await loadTrackerMod();
  const idx = await getWordIndex();
  const session = new QuranTrackerSession(idx);

  assert.equal(session.getPositionState().locked, false);

  // Auto-detect Surah Al-Mulk (67:1)
  const res1 = session.processTranscript('تبارك الذي بيده الملك وهو على كل شيء قدير', 1000);
  assert.equal(res1.matched, true);
  assert.equal(res1.autoLocked, true);
  assert.equal(res1.state.surah, 67);
  assert.equal(res1.state.ayah, 1);
  assert.equal(res1.newMistake, null);

  // Natural repetition of last phrase should NOT produce a mistake
  const resRep = session.processTranscript('وهو على كل شيء قدير', 2000);
  assert.equal(resRep.repeated, true);
  assert.equal(resRep.newMistake, null);

  // Bounded skip inside Ayah 67:2 (missing 'خلق الموت و')
  const resSkip = session.processTranscript('الذي الحياة ليبلوكم أيكم أحسن عملا', 3500);
  assert.ok(resSkip.newMistake, 'Should detect skipped words between matched anchors');
  assert.equal(resSkip.newMistake.type, 'skipped');
  assert.equal(resSkip.newMistake.surah, 67);
  assert.equal(resSkip.newMistake.ayah, 2);

  // Immediate self-correction at trailing edge should NOT trigger a false mistake
  const session2 = new QuranTrackerSession(idx, { startSurah: 67 });
  session2.processTranscript('تبارك الذي بيده الملك وهو على كل شيء قدير', 1000);
  session2.processTranscript('الذي خلق الموت والحياة ليبلوكم أيكم أحسن عملا', 1500);
  const selfCorrect1 = session2.processTranscript('أحسن عملا وهو العزيز الرحيم', 2000);
  assert.equal(selfCorrect1.newMistake, null);
  const selfCorrect2 = session2.processTranscript('وهو العزيز الغفور الذي خلق', 3200);
  assert.equal(selfCorrect2.newMistake, null);
  assert.equal(session2.getActiveMistakes().length, 0);

  // Wrong word substitution inside Ayah 67:2 ('الغفور' -> 'الرحيم')
  // First trailing window holds grace state; continuing or repeating without self-correcting confirms the mistake
  const resSubPending = session.processTranscript('أحسن عملا وهو العزيز الرحيم', 5000);
  assert.equal(resSubPending.newMistake, null);
  const resSub = session.processTranscript('وهو العزيز الرحيم الذي خلق سبع', 6200);
  assert.ok(resSub.newMistake, 'Should detect substituted wrong word');
  assert.equal(resSub.newMistake.type, 'wrong_word');
  assert.equal(resSub.newMistake.surah, 67);
  assert.equal(resSub.newMistake.ayah, 2);
});

test('computeWordPageLocation maps 620-page PDF coordinates accurately and writeMistakesToPdf preserves existing annotations', async () => {
  const loc = computeWordPageLocation({
    surah: 67,
    ayah: 2,
    wordIdx: 4,
    totalWordsInAyah: 12,
    totalSourcePages: 620,
  });
  assert.equal(loc.stdPage, 562);
  assert.equal(loc.pdfPage, 562);
  assert.ok(loc.xPercent > 8 && loc.xPercent < 92);
  assert.ok(loc.yPercent > 5 && loc.yPercent < 95);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qac-trk-pdf-'));
  try {
    const pdfPath = path.join(tmpDir, 'student.pdf');
    const doc = await PDFDocument.create();
    for (let i = 0; i < 620; i++) {
      doc.addPage([400, 600]);
    }
    // Add a simulated manual yellow annotation on page 562
    const page562 = doc.getPage(561);
    const manualAnnot = doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Ink'),
      Rect: doc.context.obj([100, 400, 140, 420]),
      C: doc.context.obj([1, 0.9, 0.1]),
      CreationDate: PDFString.of('D:20261213220030Z'),
    });
    page562.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(manualAnnot)]));
    fs.writeFileSync(pdfPath, await doc.save());

    const mistake = {
      surah: 67,
      ayah: 2,
      wordIdx: 4,
      totalWordsInAyah: 12,
      expectedWord: 'ٱلْمَوْتَ',
      heardText: 'الحياة',
      timestampMs: Date.UTC(2026, 11, 13, 22, 1, 0),
    };

    const writeRes = await writeMistakesToPdf({ sourcePdfPath: pdfPath, mistakes: [mistake] });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.written, 1);

    // Duplicate write in same spot should be skipped cleanly
    const dupRes = await writeMistakesToPdf({ sourcePdfPath: pdfPath, mistakes: [mistake] });
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.written, 0);

    const extracted = await extractPdfAnnotations(fs.readFileSync(pdfPath), { pageNumbers: [562] });
    assert.equal(extracted.length, 2);
    const trackerAnnot = extracted.find(a => a.isTrackerMistake);
    const manualOut = extracted.find(a => !a.isTrackerMistake);
    assert.ok(trackerAnnot, 'Tracker mistake annotation should be extracted');
    assert.ok(manualOut && manualOut.isYellow, 'Existing manual yellow annotation should remain intact');

    // Manual audio clips must NOT steal tracker annotations
    const fakeClip = {
      id: 'c1',
      fileName: 'c1.mp3',
      startedAt: Date.UTC(2026, 11, 13, 22, 1, 5),
      endedAt: Date.UTC(2026, 11, 13, 22, 1, 8),
      durationMs: 3000,
    };
    const matched = matchClipsToAnnotations([fakeClip], extracted, {
      sessionStartedAt: Date.UTC(2026, 11, 13, 21, 59, 0),
    });
    assert.equal(matched.markers.length, 1);
    assert.equal(matched.unmatchedNewAnnotations.some(a => a.isTrackerMistake), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
