# Beacon

Open **Website** in Impulse or choose **Website preview** with this folder open. Beacon shows three services and 24 hourly samples of p95 latency. All values come from local sample data. A service turns amber when its latency exceeds its budget.

## Change the running dashboard

1. In **Live**, choose **Health.cradle** to jump to `main()`. Change Catalog’s budget from `120` to `140`. All four tests should pass. Catalog’s 132 ms reading now fits, and the dashboard shows **All services within budget** as you edit.
2. Choose **Snapshot**. Catalog is amber again because the JSON fixture still has the original 120 ms budget. **Data** opens `views/index.preview.json` for editing. Switching sources never overwrites either file.
3. Return to **Live**. In `Health.cradle`, change `p95 > budget` to `p95 >= budget`. A service exactly on budget would now count as slow. **Last good result** keeps the previous values visible. Choose **Show** to open the failing test, then change the comparison back to restore live updates.

In `const main = () -> Dashboard -> …` the first arrow introduces the return type. The second starts the calculation. The expression `services.filter(row -> row.over).length` counts the warnings.

## Try the preview

1. Open the Catalog row to see the note behind its warning.
2. Choose **CSS** to edit `assets/style.css`. Change `--warning` and watch the row update.
3. Switch between **Fit**, **390 px**, **768 px** and **1280 px** to check the layout. The footer displays the simulated viewport and scale.
4. Choose **Inspect element in source** and hover over a chart bar to see the tag and line number. Click to select its opening tag in `views/index.html`. All 24 bars come from one template loop.

## Use your own page

For a live page, start `views/report.html` with this comment, optionally after the HTML doctype. The path is relative to the page and must stay in the workspace.

```html
<!-- cradle-preview: ../Report.cradle -->
<h1>{{ title }}</h1>
```

In `Report.cradle`, export a pure function called `main` that takes no arguments and returns a record.

```cradle
record Report { title: text }
const main = () -> Report -> Report { title: "System status" }
export { main }
```

Live checks the model and its connected project in an isolated compiler worker. If the checks and tests pass, it calls `main()` and uses the returned fields. Failed edits keep the most recent good result for this page and model while the preview is open. Without a previous result, Impulse tries an adjacent `report.preview.json` object and shows the cause of the failure. Live checks have a four-second limit. Keep source under 1 MB and the returned record under 96 KB.

Omit the comment for a static HTML page with optional JSON data. Both modes understand dotted fields such as `{{ service.name }}`, simple `if` and `for` blocks, `else` and the filters `length`, `capitalize`, `upper`, `lower` and `trim`.

Link a local stylesheet and simple SVGs with relative paths. A path such as `/assets/style.css` in a Cradle view resolves inside its project. Use **Links** to open a local HTML target or jump to a section, including in Mac WebKit.

Scripts, remote assets, form submissions and server calls stay off in the preview. Start the actual web application to exercise those features.
