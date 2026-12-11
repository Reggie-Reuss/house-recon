# house-recon

Due diligence for a house you are thinking of buying. Type an address and get the story the listing doesn't tell: a dated history of the house, red flags, the county record, a seller-motivation score, and an offer ladder with estimated acceptance odds.

**[Open the analyzer](https://reggie-reuss.github.io/house-recon/)** · [Chrome extension](https://chromewebstore.google.com/detail/house-recon-companion/hfeipempelbcdegkngoibcbfihpnadfm) · [Edge add-on](https://microsoftedge.microsoft.com/addons/detail/pcjimembldibfmigkhcpbpgfjlkoncdj) · [Sample report](examples/742-juniper-hollow-ln-anytown-oh-45099/report.md) · [Methods](METHODS.md)

<a href="https://reggie-reuss.github.io/house-recon/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/site-hero-dark.png">
    <img alt="The house-recon analyzer, with a sample report for a fictional house" src="docs/assets/site-hero-light.png">
  </picture>
</a>

It comes three ways, all running the same analysis engine:

| | Install | What it adds |
| --- | --- | --- |
| **[Web analyzer](https://reggie-reuss.github.io/house-recon/)** | Nothing | The full analysis, computed in your browser. You bring the pages in by copy and paste or a bookmarklet. |
| **[Companion extension](extension/)** | One click from the Chrome or Edge store | Fetches the listing, market and sold-comps pages for you, in a minimized window of your own browser. |
| **[Command-line version](#the-command-line-version)** | Python and Chrome | A full dossier: listing photos, map captures, county contradiction checks and an optional AI review. |

## What you get

- **A dated history.** Listing events (listed, price changes, pending, back on market, sold) and county deed transfers in one timeline, so a house that has been on and off the market for a year can't hide it.
- **Red flags,** computed automatically: price cuts and relists, failed pendings, flips (a short hold followed by a big markup), tax-assessment jumps without matching permits, county reappraisal jumps, and, in the command-line version, beds, baths, square footage or year built that disagree with the county.
- **The county record** where it is supported: owner, parcel, transfers, value history, current taxes, permits, and an Ohio tax projection at the asking price. The web analyzer covers 33 counties in Ohio and Indiana.
- **A seller-motivation score** from 0 to 100, built from documented signals: days on market, cuts, failed pendings, relists, and, from the county record, an absentee owner, the gap to the county value and the seller's cost basis.
- **An offer ladder:** four offers with estimated acceptance odds and expected savings. It is anchored to your zip's real market (median sale-to-list ratio and days on market) and to a value estimate from recent sold comps, and it says which mode it used and shows the math.
- **A view from above:** public-domain aerial imagery of the house and its surroundings as soon as the address is found, with one-click links to Google Street View and Google Maps satellite.
- **A Markdown report** to keep, share with your agent, or hand to an LLM.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/site-report-dark.png">
  <img alt="The report's scorecard: asking price, sold-comps value, time on market, seller motivation, red flags and the offer ladder" src="docs/assets/site-report-light.png">
</picture>

## Use it in your browser

Open **[reggie-reuss.github.io/house-recon](https://reggie-reuss.github.io/house-recon/)**, type an address and pick the match. Then bring in the pages one of three ways:

1. **The companion extension** ([Chrome](https://chromewebstore.google.com/detail/house-recon-companion/hfeipempelbcdegkngoibcbfihpnadfm), [Edge](https://microsoftedge.microsoft.com/addons/detail/pcjimembldibfmigkhcpbpgfjlkoncdj)). Click **Fetch pages automatically**. It loads the listing, the zip's market page and the recent-sales search in a minimized window, reads them and closes them, in about 10 to 30 seconds, and the report renders itself. If a site asks for a human check, that window comes forward and waits for you.
2. **The Grab page bookmarklet.** Drag it to your bookmarks bar once; on each page, one click scrolls the page and copies its text, and the analyzer's box fills itself when you switch back.
3. **Copy and paste.** <kbd>Ctrl</kbd>+<kbd>A</kbd>, <kbd>Ctrl</kbd>+<kbd>C</kbd> on each page. The boxes fill from your clipboard.

**Load demo data** runs the whole thing on a fictional house first.

### Why it works this way

Listing sites block scraping servers, but they serve normal visitors. So house-recon never asks a server to fetch a listing: the pages are opened in *your* browser, with your own session, and the analyzer reads their text. That keeps the project free to run, with no API keys, accounts or proxy servers, and it means nothing you fetch is uploaded anywhere.

### What the page sends

- The address, to the [U.S. Census Bureau geocoder](https://geocoding.geo.census.gov/) and Zillow's address suggester, to pin down the exact house (off-market homes included).
- The address, to the [county Worker](workers/county/), when the house is in a supported county.
- The map area around the house, to [USGS The National Map](https://www.usgs.gov/programs/national-geospatial-program/national-map), for the aerial view (public-domain USDA NAIP imagery, about 1 metre per pixel).
- On the published copy only, a cookie-free visit counter ([Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/)) receives the page path, the referring site, browser and system versions, and page-speed timings. The snippet at the end of `<head>` in `docs/index.html` runs only on `reggie-reuss.github.io`, so forks and local copies send nothing.

Page text you paste or fetch never leaves your machine. The extension's own privacy policy is in [extension/PRIVACY.md](extension/PRIVACY.md).

## The command-line version

Point it at an address. It drives your locally installed Chrome (headed, so you see it work), gathers everything, and writes a report plus every listing photo for visual review.

![Terminal output of a house-recon run](docs/assets/terminal.png)

On top of the browser analysis it adds:

- **Full-resolution listing photos**, saved locally, with a photo index and a checklist for condition review (roof, grading, water staining, deferred maintenance, staging tricks).
- **Google Maps captures:** satellite and street view, for lot context, neighbours and the roofline.
- **County contradiction checks:** listing facts compared with the county's dwelling card.
- **An optional AI review (`--ai`)**: a Claude vision pass over every photo (condition notes and defects per photo), then a synthesis over the whole dossier: condition grade, work items with urgency and cost ranges, an AI-refined offer ladder with the evidence for each step, negotiation points and a bottom-line verdict.

| | Offline (default) | With the AI review (`--ai`) |
| --- | --- | --- |
| Needs | Python and Chrome. No AI, no API key. | Also `pip install anthropic` and Anthropic API credentials |
| Data gathering, timeline, red flags, tax projection | ✅ | ✅ |
| Offer ladder | ✅ market-anchored, heuristic fallback | ✅ plus an AI-refined ladder with a rationale per step |
| Photo review | Photo index and a checklist to fill in | ✅ condition notes and defects per photo |
| Work items and costs, verdict | You fill them in | ✅ itemized, with a bottom-line verdict |

The AI review uses the official [Anthropic Python SDK](https://github.com/anthropics/anthropic-sdk-python) with structured JSON-schema outputs (default model `claude-opus-5`; change it with `--ai-model`). Credentials come from `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile.

### Install

Needs **Python 3.10+** and **Google Chrome or Microsoft Edge** (no separate browser download).

```bash
pip install -r requirements.txt

# only if you have neither Chrome nor Edge:
python -m playwright install chromium

# only for the AI review:
pip install anthropic
```

### Run

```bash
python house_recon.py "123 Main St, Anytown, OH 45000" --out reports

# add the AI review to a house you already ran, without fetching again:
python house_recon.py "123 Main St, Anytown, OH 45000" --out reports --resume --ai
```

Each run writes to its own folder:

```
reports/
└── 123-main-st-anytown-oh-45000/
    ├── report.md        # facts, timeline, red flags, offer ladder, photo index
    ├── photos/          # full-resolution listing photos
    ├── maps/            # satellite and street-view captures
    └── raw/             # raw captured data (JSON/HTML), for reproducibility
```

`reports/` is gitignored on purpose: reports hold real addresses, owner names and transactions. Keep them out of any public fork.

<details>
<summary>All flags</summary>

| Flag | Default | What it does |
| --- | --- | --- |
| `--out DIR` | `reports` | Output folder. Each run writes to `DIR/<address-slug>/`. |
| `--county NAME` | auto | County adapter. Detected from the address when possible; `butler-oh` ships today. |
| `--headless` | off | Run the browser headless. Expect more blocks; headed is the supported mode. |
| `--skip-photos` | off | Don't download listing photos. |
| `--skip-maps` | off | Don't capture satellite and street views. |
| `--skip-county` | off | Skip the county auditor pull (useful outside supported counties). |
| `--skip-trulia` | off | Skip the Trulia cross-reference. |
| `--skip-market` | off | Skip the zip market stats and sold comps. |
| `--zillow-url URL` | auto | Use this Zillow `/homedetails/` URL if the address search lands on the wrong house. |
| `--resume` | off | Don't fetch; reload `raw/parsed.json` and photos from the last run of this address. |
| `--refresh-market` | off | With `--resume`: fetch only the zip market stats and sold comps again. |
| `--ai` | off | Turn on the AI review. |
| `--ai-model MODEL` | `claude-opus-5` | Claude model for the AI review. |
| `--ai-photos N` | 30 | Most photos sent for review. |
| `--ai-batch N` | 10 | Photos per vision request. |

`python house_recon.py --help` is the authoritative list.

</details>

## How it is built

```mermaid
flowchart LR
  addr([Address]) --> census[Census geocoder<br/>and Zillow suggester]
  subgraph browser [Your browser]
    pages[Listing, market and<br/>sold-comps pages] -->|extension, bookmarklet<br/>or copy and paste| engine[recon.js engine]
    engine --> report[Report and<br/>Markdown download]
  end
  census --> pages
  addr --> worker[County Worker<br/>on Cloudflare] -->|auditor record| engine
```

- **One engine, two languages.** `house_recon.py` is the reference implementation. `docs/recon.js` is a line-for-line port of its parsers and analysis, and `examples/make_demo.py` builds the same synthetic house for both, so the two can be checked against each other number for number.
- **County records through a Worker.** County auditor portals are public but send no CORS headers, so a page can't read them. A small Cloudflare Worker (free tier) does the portal's session-and-search exchange and returns the record as JSON. Its county list is generated by a crawler that walks whole states for supported portal platforms and checks each one live, rather than a hand-picked list; the page loads it from the Worker at startup.
- **No build step and no dependencies** on the web side: plain HTML, CSS and JavaScript, served by GitHub Pages.

| Path | Job |
| --- | --- |
| `house_recon.py` | The command-line pipeline: browser automation, parsers, analysis, offer ladder, AI review, report |
| `docs/index.html`, `docs/app.js` | The analyzer page: address lookup, page intake, extension handshake, report |
| `docs/recon.js` | The analysis engine, ported from `house_recon.py` |
| `docs/bookmarklet.js` | The Grab page bookmarklet |
| `docs/demo-data.js` | The demo house, generated by `examples/make_demo.py` |
| `extension/` | The Manifest V3 companion extension, its store listing notes and privacy policy |
| `workers/county/` | The county-records Worker and its generated county registry |
| `examples/` | The synthetic demo house and its full sample report |
| `validation/` | The 50-state validation harness and its results (aggregates only) |
| [`METHODS.md`](METHODS.md) | The due-diligence methodology, including methods not yet automated |
| [`VALIDATION.md`](VALIDATION.md) | How the market anchors were tested, and what broke |

## Validation

The offer ladder leans on two numbers read from public pages: the zip's market stats and the median $/sqft of recent sales. Both were tested on **3 zip codes in every state** (150 zips, about 330 live page loads):

- Market stats parsed in **100%** of zips, with no blocks.
- Sold comps parsed in **94.7%** of zips (at least 3 comps each; 4,789 sold rows in all).
- The comps median landed within 0.5× to 2× of the market page's independently computed median in **96.5%** of comparable zips, and the median ratio was 1.065.

The campaign found and fixed two real parser bugs (a $2M cap that erased luxury markets, and counties that don't publish square footage) and mapped where the anchors are weak: non-disclosure states and condo-heavy zips. Full write-up and the rerunnable harness: [VALIDATION.md](VALIDATION.md).

## Limits, said plainly

- **The odds are estimates, not predictions.** The offer ladder is calibrated against public market data, not fitted to real offer outcomes; that would need licensed MLS data. Treat it as a starting point for a conversation with your agent.
- **County coverage is partial.** 33 counties in Ohio and Indiana today. Most other counties run portals that refuse any non-browser client (Schneider Beacon/qPublic) or charge for records, so a server can't fetch them; fetching them through the extension is on the roadmap.
- **It reads page text.** Listing and market data come from Zillow and Redfin pages as you see them. If a site changes its layout a parser can miss fields; the report counts fields it couldn't read and says so.
- **The tax projection is Ohio only**, because it uses Ohio's assessment rules.
- **The aerial view is soft up close.** The free imagery is about 1 metre per pixel, so it shows the lot, the roofline and the neighbours, not the condition of the roof. The Google Maps satellite link is sharper.
- **No Firefox yet** for the extension (it needs a Manifest V3 port).
- **It is not an inspection, an appraisal, a title search, or legal or financial advice.** Verify anything that matters with licensed professionals, and respect the terms of service of the sites you use.

## Contributing

- **A county adapter.** Another county on a supported platform (Tyler iasWorld, WTH GIS) is usually a one-line registry entry in the Worker; see [workers/county](workers/county/). A new platform means a new adapter in both the Worker and `house_recon.py`.
- **Parser or engine changes** go in `house_recon.py` first, then the same change in `docs/recon.js`. Rerun `python examples/make_demo.py` to rebuild the sample report and the web demo from one source.
- Bugs and ideas: [open an issue](https://github.com/Reggie-Reuss/house-recon/issues).

## Licence

MIT. See [LICENSE](LICENSE). The Inter font embedded in the web page is under the SIL Open Font License 1.1 ([docs/fonts/Inter-OFL.txt](docs/fonts/Inter-OFL.txt)).

Not affiliated with Zillow, Redfin, Trulia or any county. house-recon is informational tooling, not professional advice.
