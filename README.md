# SundayTag

SundayTag is the kids' check-in, name-tag and attendance app for **Lake Travis United Methodist Church**. Volunteers use it at the welcome desk on a laptop, tablet or phone.

- **Check-in desk (one screen).** The service is picked once per device each Sunday and stays visible at the top, with a live count and a **Change** button. A volunteer searches by a child's name, a parent's name or the last digits of a phone number, taps the children who are here, and taps **Check In & Print**. That goes straight to the browser's print dialog, with no preview step in between. A returning family takes four actions: type, tap, tap, print. The confirmation shows the printed tags with a **Reprint** button for each, plus **Reprint all**, **Undo** and **Next family**. Children already checked in show "✓ In 9:03" and their own Reprint button. **+ New family** is always one tap away: a quick-add form saves the family and returns to the desk with the new children selected, ready to print. A child counts once per service, enforced by the database. The date is the church's local date (America/Chicago).
- **Pickup (check-out) at the welcome desk.** At check-in, each family gets a 3-character pickup code for the day, such as `K7M`. The code is printed on every child's tag and on one extra **parent pickup tag**; the extra tag can be turned off under Settings. At pickup, the volunteer switches the desk to **Check out** and types the code from the parent's tag. The family's children appear already selected, and the volunteer taps **Check Out**. A wrong code is refused. If the parent has lost the tag, the volunteer searches by name and must choose which adult is picking up; that pickup is recorded as "no tag". The roster shows who is still in the room and who was picked up, when, and how. Headcounts count check-ins, so they don't drop when children are picked up.
- **Name tags.** Each tag shows the child's name, classroom, service and date, plus an **ALLERGY ALERT** box when allergies are recorded. Phone numbers and allergy details never appear on a tag; they show only in the signed-in staff view. Label size is configurable, with a live preview under Settings.
- **Staff area** (the **Staff area** button at the desk). Contains the live roster, attendance history, family records and editing, Google Form imports, and settings. None of these appear on the desk. The only edit allowed at the desk is choosing a classroom for a child who has none, because a tag can't be printed without one.
- **Attendance.** There is a live roster with a headcount per service and per classroom. Staff can look up attendance by date range, service, classroom or child, and export it to CSV: one row per child per service, or one row per service with a column per classroom. Admins can also export the family list (one row per child, with guardians, phones and allergies). Dates are YYYY-MM-DD and times are 24-hour local time, so every column sorts correctly in Excel, Numbers or Google Sheets. Admins can add past check-ins (for example from paper sheets) and correct or delete wrong ones; every change goes to the audit log. Volunteers can only undo or fix today's check-ins.
- **Families.** A family has one or more children and one or more guardians, and each guardian has a name and phone number. Each child has a classroom or age group and an allergy field with three states: *Information not provided*, *No known allergies* and *Has allergies* (with details).
- **Google Form import.** Signed-in staff pull new responses from the response sheet. The server reads it with a service account, so credentials stay on the server. The field mapping is configurable and can be auto-filled from the column names. Staff preview each new response with possible matches to existing families, then choose to create a family, update a match, skip, or decide later. Changes to a returning family's phone numbers or allergies are flagged for review and applied only if left ticked. Processed responses are tracked so they are never imported twice. Uploading a CSV download of the sheet also works.
- **Staff access.** Every family, phone, allergy and attendance endpoint requires sign-in. There are two roles, *volunteer* and *admin*.

![Check-in desk](docs/screenshots/02-checkin-family.png)
![Confirmation with reprint](docs/screenshots/03-confirmation.png)

## Running it on a church computer (no technical setup)

Download the ready-made zip, unzip it, and double-click **Start SundayTag (Windows).bat** (or **Start SundayTag (Mac).command**). The first run creates the admin account in the browser, and the window shows the address that tablets and phones on the same Wi-Fi should open. See [START-HERE.txt](START-HERE.txt) for the step-by-step guide.

## Running it from the command line

You need Node.js 22.13 or newer. There are no npm dependencies; the database is SQLite through the built-in `node:sqlite` module.

```bash
ADMIN_EMAIL=you@ltumc.org ADMIN_PASSWORD='choose-a-long-password' npm start
```

That creates the first admin on first run. Then open http://localhost:3000. You can also add users afterwards:

```bash
npm run create-user -- --email someone@ltumc.org --name "Someone" --role volunteer
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Where to listen |
| `DB_PATH` | `data/sundaytag.db` | SQLite database file (back this up) |
| `COOKIE_SECURE` | unset | Set to `1` when served over HTTPS (recommended) |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | unset | Path to the service-account JSON key (keep it outside the repo) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | unset | Alternative: the key JSON itself |

In production, put SundayTag behind HTTPS (a reverse proxy such as Caddy or nginx) and set `COOKIE_SECURE=1`.

### Connecting the Google Form

1. In Google Cloud, create a service account, enable the **Google Sheets API** and download a JSON key. Put the key on the server and point `GOOGLE_SERVICE_ACCOUNT_FILE` at it.
2. Open the form's response spreadsheet and **share** it with the service account's email address as a Viewer.
3. In SundayTag, go to **Settings** and paste the sheet link, the tab name (usually `Form Responses 1`) and the public registration form link (it appears on the check-in screen).
4. Go to **Staff area → Import → Field mapping** and click **Load columns from Google Sheet**. Accept the auto-fill, adjust as needed, and save. A form question can map to a first name and last name, or to one "full name" column. The allergy mapping takes either a details question, or a yes/no question plus a details question. A blank allergy answer becomes *Information not provided*.

### Printing labels

Printing uses the browser's print dialog. Each tag is one page sized to the label (default 3½″ × 1⅛″, Dymo 30252), and you can change the size under **Staff area → Settings → Name tag labels**. In the print dialog, choose the label printer, set margins to **None** and scale to **100%**. Chrome and Edge remember these settings per printer. **Print test label** in Settings prints a sample tag with the values on screen.

**Dymo LabelWriter 450 on a Mac:** install DYMO Connect for Desktop (it includes the driver) and print from Chrome, not Safari. In Chrome's print dialog, under More settings, set the paper size to the label (for example *30252 Address*), margins *None* and scale *Default*. If tags print sideways, tiny, cut off or across two labels, turn on **Turn labels on end when printing** in Settings: SundayTag then prints a portrait page (1⅛″ × 3½″) with the tag rotated, which is how Dymo's Mac driver defines its labels.

### Print station (phones and iPads print on the church computer's printer)

Phones and iPads usually can't print to a USB label printer. Instead, the computer with the printer opens the **Print station** page (`/#/print-station`); devices queue their tags on the server and the station prints them. `Start Print Station (Windows).bat` / `(Mac).command` open that page in a separate Chrome (or Edge) profile with `--kiosk-printing`, so tags go straight to the computer's **default printer** with no print window. Make the label printer the default and set its paper size in the printer's preferences.

- Each device chooses **Tags print: At station / On this device** (button next to Check in / Check out). Until a device chooses, it uses the station whenever one has been running in the last 6 hours.
- The station long-polls the server, so tags print within a second even when its window is in the background. A job is handed to one station only, and a print is recorded against each check-in as it's handed over.
- Devices show "✓ Printed at the print station", or warn when the station isn't connected; jobs then wait in the queue. Jobs waiting more than 2 hours are dropped, so nothing prints a week late.
- Print jobs hold only label-safe data (names, classroom, date, pickup code, the allergy-alert flag). All print endpoints require sign-in.

### No printer here (late check-ins away from the printer)

A device set to **Tags print: No printer** checks kids in as usual (**Check In, no tags**) and then shows the family's pickup code in large letters with each child's name, classroom and allergy alert, for volunteers to write stickers by hand. Nothing is printed or queued; the roster marks those children **No tag printed** so real tags can be reprinted later. Pickup by code works the same.

## Tests

```bash
npm test
```

The browser tests need Playwright (`npm i -D playwright && npx playwright install chromium`). They run against a fresh database and a mock Google OAuth and Sheets server that checks the service-account signature. The workflow test does the following:

1. Imports a family with two children from the sheet.
2. Checks both children in to 9:00 Traditional from the desk in four actions (search, tap, tap, Check In & Print), with no dialog before printing.
3. Prints two name tags plus the parent pickup tag, and renders them to PDF to confirm three label-sized pages.
4. Reprints one label from the confirmation.
5. Confirms the service headcount is still **2** (and that 3 tags were printed).

It also covers pickup by code, pickup with no tag, adding a new family from the desk, a returning family's phone and allergy changes, past-check-in corrections, role restrictions, and the tablet and phone layouts. Screenshots go to `test-output/`.
