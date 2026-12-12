"""Snapshot the public class schedule into web/demo-data.json for demo mode.

Usage:  python tools/make_demo_data.py [schedule_url]
Reads only the public (signed-out) schedule page. Mirrors parseSchedulePage() in
supabase/functions/api/index.ts.
"""
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

URL = sys.argv[1] if len(sys.argv) > 1 else \
    "https://www.supersaas.com/schedule/Monon_Community_Center/Group_Fitness_Schedule"


def local_to_utc(local_epoch, from_utc):
    for i in range(0, len(from_utc), 2):
        utc = local_epoch - from_utc[i + 1]
        if utc >= from_utc[i]:
            return utc
    return local_epoch - (from_utc[-1] if from_utc else 0)


def iso(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def main():
    req = urllib.request.Request(URL, headers={"User-Agent": "ClassClaim/1.0 (demo snapshot)"})
    page = urllib.request.urlopen(req, timeout=30).read().decode("utf-8")

    start = page.index("var app=") + len("var app=")
    rows = json.loads(page[start:page.index("\n", start)].strip().rstrip(";"))

    def arr(name):
        m = re.search(r"\b" + name + r"\s*=\s*(\[[^\]]*\])", page)
        return json.loads(m.group(1)) if m else []

    from_utc, open_times = arr("from_utc"), arr("open_times")
    lead = re.search(r"Reservations open (\d+) hours? prior", page, re.I)
    lead_hours = int(lead.group(1)) if lead else 48

    classes = []
    for a in rows:
        desc = str(a[8] or "").replace("\r\n", "\n")
        m = re.search(r"Instructor:\s*([^\n]*)", desc, re.I)
        start_local, end_local = a[0], a[1]
        d = datetime.fromtimestamp(start_local, timezone.utc)
        weekday = (d.weekday() + 1) % 7  # Sunday = 0
        day_start = start_local // 86400 * 86400
        open_min = open_times[weekday] if len(open_times) >= 7 else 300
        opens_local = day_start + open_min * 60 - lead_hours * 3600
        classes.append({
            "slot_id": a[2],
            "name": str(a[7]).strip(),
            "instructor": (m.group(1).strip() or None) if m else None,
            "description": re.sub(r"^\s*Instructor:[^\n]*\n*", "", desc, flags=re.I).strip() or None,
            "room": (a[10] or "").strip() or None,
            "format": a[6],
            "capacity": a[3],
            "booked": min(a[4], a[3]),
            "waitlist": a[9] or 0,
            "starts_at": iso(local_to_utc(start_local, from_utc)),
            "ends_at": iso(local_to_utc(end_local, from_utc)),
            "opens_at": iso(local_to_utc(opens_local, from_utc)),
            "local_date": d.strftime("%Y-%m-%d"),
            "local_time": d.strftime("%H:%M"),
            "weekday": weekday,
            "removed_at": None,
        })

    out = Path(__file__).resolve().parent.parent / "web" / "demo-data.json"
    out.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "lead_hours": lead_hours,
        "classes": classes,
    }, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {len(classes)} classes to {out}")


if __name__ == "__main__":
    main()
