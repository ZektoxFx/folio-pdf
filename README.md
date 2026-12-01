<p align="center"><img src="public/icon-192.png" width="128" height="128" alt="Folio icon"></p>

# Folio: PDF tools in the browser

**Live:** https://folio-pdf-sable.vercel.app

All 31 tools run locally in the browser, so files are never uploaded. The two AI tools are the exception: they send the chosen PDF to the Anthropic API using your own key.

```
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/ — host anywhere (Vercel, Netlify, GitHub Pages)
```

| Category | Tools |
|---|---|
| Organize | Merge, Split, Remove pages, Extract pages, Organize (drag/rotate/delete/blank), Scan to PDF (camera) |
| Optimize | Compress, Repair, OCR (19 languages) |
| Convert to PDF | JPG/PNG/WEBP, Word (.docx), PowerPoint (.pptx), Excel (.xlsx/.xls/.ods/.csv), HTML |
| Convert from PDF | PDF→JPG/PNG (pages or embedded images), Word, PowerPoint, Excel, PDF/A |
| Edit | Rotate, Page numbers, Watermark, Crop, Edit (text, images, shapes, highlight, draw, whiteout) |
| Security | Unlock, Protect (AES-256), Sign, Redact (true removal), Compare (text or visual) |
| AI | Summarize, Translate (Claude, bring your own API key) |

Engine self-check: with the dev server running, open the browser console and run
`(await import('/src/selftest.js')).default()` — 33 checks across every tool.

## Known limits (browser-only conversion)
- Word/Excel/HTML → PDF are rendered as page images (text not selectable; run OCR after if needed). Old binary `.doc`/`.ppt` are not supported, only `.docx`/`.pptx`.
- PowerPoint → PDF draws text, pictures, fills and tables; charts, SmartArt and fancy shapes are skipped.
- PDF → Word "Editable" keeps text and headings, not exact layout; "Exact look" keeps layout as images.
- PDF/A adds metadata + sRGB output intent; tick "Flatten pages" when the source uses non-embedded fonts. Not validated with veraPDF.
- OCR downloads its engine and language data from a CDN on first use.
- Not included: iLovePDF's cloud features (accounts, e-signature requests sent to other people, saved workflows).
