/*
 * Reading bank statements (PDF, photo/screenshot or CSV) into entries.
 *
 * The file is turned into text (CSV, or a PDF's text layer) or images
 * (photos, screenshots, scanned PDFs), then Claude – through the artifact's
 * `sample` capability – lists the payments as JSON, sorted into the
 * family's categories and following the import rules in README.md.
 * Nothing is saved here: the app shows the list for the family to check.
 */
(function (root) {
  'use strict';

  const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  const MAX_TEXT = 120000;
  const MAX_PAGES = 5;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load the PDF reader'));
      document.head.appendChild(s);
    });
  }

  let pdfReady = null;
  function loadPdfJs() {
    // The worker script is loaded first so pdf.js runs it on the page
    // itself; artifacts can't start a worker from another site.
    if (!pdfReady) {
      pdfReady = loadScript(PDFJS + 'pdf.worker.min.js').then(() => loadScript(PDFJS + 'pdf.min.js'));
    }
    return pdfReady.then(() => root.pdfjsLib);
  }

  /** Turn the chosen file into {text} or {images}. */
  async function readFile(file, maxImages) {
    const name = (file.name || '').toLowerCase();
    if (file.type.startsWith('image/')) return { images: [file], kind: 'image' };
    if (name.endsWith('.csv') || file.type === 'text/csv' || file.type === 'text/plain') {
      return { text: (await file.text()).slice(0, MAX_TEXT), kind: 'csv' };
    }
    if (name.endsWith('.pdf') || file.type === 'application/pdf') {
      const pdfjs = await loadPdfJs();
      const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      let text = '';
      for (let i = 1; i <= doc.numPages && text.length < MAX_TEXT; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        // Keep the statement's rows: start a new line where the text does.
        let lastY = null;
        for (const item of content.items) {
          const y = item.transform ? Math.round(item.transform[5]) : null;
          text += (lastY !== null && y !== lastY ? '\n' : ' ') + item.str;
          lastY = y;
        }
        text += '\n\n';
      }
      if (text.replace(/\s/g, '').length > 40) return { text: text.slice(0, MAX_TEXT), kind: 'pdf' };
      // A scanned PDF has no text: send its first pages as pictures.
      const images = [];
      const pages = Math.min(doc.numPages, maxImages || 1, MAX_PAGES);
      for (let i = 1; i <= pages; i++) {
        const page = await doc.getPage(i);
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        images.push(await new Promise((r) => canvas.toBlob(r, 'image/png')));
      }
      return { images, kind: 'scanned pdf', pagesSkipped: doc.numPages - pages };
    }
    throw new Error('Choose a PDF, a photo or screenshot, or a CSV file');
  }

  function buildPrompt(state, wallet, payload) {
    const cats = state.categories.map((c) => `${c.id}: ${c.name}`).join('\n');
    const accounts = state.wallets.map((w) => `${w.name} (${w.currency})`).join(', ');
    return `You are reading a bank or card statement for a family in Zimbabwe so their spending can be tracked.
The statement is for this account: ${wallet.name}, currency ${wallet.currency}.
The family's own accounts: ${accounts}. They also have an Amex card.

List every transaction on the statement. For each one decide whether it is household SPENDING to include.

Rules:
- Include money going out for goods, services, subscriptions, bills, fees and charges.
- Exclude money coming in (salary, invoices paid to them, interest, refunds): include=false, reason "income".
- Exclude transfers between the family's own accounts (e.g. Wise to Monzo, top-ups, money sent to Sarah Thompson herself): include=false, reason "own transfer".
- Exclude cash withdrawals (ATM): include=false, reason "cash withdrawal" – cash is recorded when it is spent.
- A payment to American Express from this account is paying off the Amex card: include it with categoryId "amex_unsorted" and description "Amex payment".
- Payments to Leah or Chitova Limited are the UK runner: categoryId "runner_uk".
- amount: a positive number, the amount that left THIS account, in ${wallet.currency}. If the purchase was in another currency, keep the account amount and add the original to the description, e.g. "Ticketmaster (R3,807.50)".
- date: YYYY-MM-DD.
- description: a short, readable merchant or payee name.
- categoryId: the best fit from the list below; "other" if unsure.
- bankId: the statement's own transaction id or reference if it shows one, else "".

Categories (id: name):
${cats}
amex_unsorted: Amex – not broken down

Reply with only a JSON array, one object per transaction, e.g.
[{"date":"2026-12-01","description":"Netflix","amount":12.99,"categoryId":"subscriptions","include":true,"reason":"","bankId":"CARD-123"}]
${payload.text ? `\nThe statement (${payload.kind}):\n\n${payload.text}` : `\nThe statement is in the attached image${payload.images.length > 1 ? 's' : ''}.`}`;
  }

  /** Clean up what Claude returned; drop anything unusable. */
  function normalise(rows, state) {
    if (!Array.isArray(rows)) throw new Error('Claude did not return a list of payments');
    const known = new Set(state.categories.map((c) => c.id).concat(['amex_unsorted']));
    return rows
      .map((r) => ({
        date: String(r.date || '').slice(0, 10),
        description: String(r.description || '').trim().slice(0, 120),
        amount: Math.round(Math.abs(Number(r.amount)) * 100) / 100,
        categoryId: known.has(r.categoryId) ? r.categoryId : 'other',
        include: r.include !== false,
        reason: String(r.reason || '').slice(0, 60),
        bankId: String(r.bankId || '').replace(/[^A-Za-z0-9_\-.~:@+]/g, '').slice(0, 120),
      }))
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.amount > 0);
  }

  /** Mark rows that are already in the app (same bank id, or same account, day and amount). */
  function markDuplicates(rows, state, wallet, idPrefix) {
    return rows.map((r) => {
      const id = r.bankId ? `${idPrefix}_${r.bankId}` : null;
      const dup = state.transactions.some(
        (t) => (id && t.id === id) || (t.walletId === wallet.id && t.date === r.date && Math.abs(t.amount - r.amount) < 0.005)
      );
      return { ...r, id, duplicate: dup };
    });
  }

  const api = { readFile, buildPrompt, normalise, markDuplicates };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BudgetImport = api;
})(typeof self !== 'undefined' ? self : this);
