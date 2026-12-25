# Demo script: Tab Agent (about 2½ minutes)

## Before recording

1. Load the extension at `chrome://extensions` (Developer mode → **Load unpacked**), then add your Gemini key under **AI ⚙** and press **Save**.
2. Window A: open three or four articles, for example Wikipedia pages.
3. Window B: open these three product pages from a public practice shop:
   - https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html
   - https://books.toscrape.com/catalogue/tipping-the-velvet_999/index.html
   - https://books.toscrape.com/catalogue/soumission_998/index.html
4. Open the panel in window A and press **Clear logs**, so the log holds only the demo runs.

## Record

1. **Prove an LLM can't do it alone (20 s), window A.** Paste the first example into a plain Gemini chat. It can't see your tabs, so it can only ask for them or guess. "My agent uses tools instead."
2. **Reading time (35 s), window A.** Popup → **Ask Tab Agent** → first example → **Run agent**. Point at the numbered iterations and at "query sends all 5 messages so far", then open one `read_tab` result to show the word count.
3. **Shopping total (40 s), window B.** Second example. Point at the `calculate` call, then open the popup to show the saved "Shopping shortlist". The right total is £140.05 (£51.77 + £53.74 + £50.10, less 10%).
4. **What isn't saved yet (25 s), window B.** Open one more page, then run the third example. Only the new page should be saved, and the answer should say 25% (1 of 4 tabs).
5. **Logs (10 s).** Press **Download logs** and show the file.

## The rule that decides the score

The instructor gives zero if the output doesn't show more than two loop iterations. Each example should show at least five here. The line under every answer gives the count, so keep it on screen for a moment. If a run shows fewer than four, don't use it: run it again.

## After recording

Put the downloaded `LLM_LOGS.md` in the `logs/` folder, read it for anything private, and check that the table at its top matches the tools table in the README.
