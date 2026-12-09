# One-page report: next step (Eraser architecture)

Files:
- `docs/benchmarks/one-page-report.html`: source (A4, two columns, must stay ONE page)
- `docs/benchmarks/one-page-report.pdf`: printed from the HTML with Edge

## Task for the next session
Replace **section 2 "Architecture: before vs now"** in `one-page-report.html` with the system design
diagram from the user's **Eraser.io** workspace (the `eraser` MCP server, `https://app.eraser.io/api/mcp`).

1. Use the Eraser MCP tools to find the project's system design diagram (ask the user for its name/link if several match).
2. Export it as an image (PNG/SVG) into `docs/benchmarks/img/`, or rebuild it from its diagram code.
3. Put it in section 2. Keep the meaning of the current section:
   - before vs now (red = old slow path, green = fix)
   - † on changes built but not yet measured (redirect fast path, memory LRU, Nginx rate limit, 30 s analytics cache)
4. Keep every number unchanged; all of them come from `PERFORMANCE_REPORT.md` (sections 7–9).
5. Re-print and check it is still exactly one page:

```powershell
$html = (Resolve-Path docs\benchmarks\one-page-report.html).Path
$pdf  = Join-Path (Split-Path $html) 'one-page-report.pdf'
& 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' --headless=new --disable-gpu --no-pdf-header-footer "--print-to-pdf=$pdf" "file:///$($html -replace '\\','/')"
```

Prompt to start with in the terminal:
> Read docs/benchmarks/ONE_PAGE_REPORT_NEXT.md and do the task: take my system design architecture from Eraser.io and put it in the one-page report.
