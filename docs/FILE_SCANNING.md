# File Scanning (Malware)

Written 2026-11-30 on branch `implementation-fixes`. Code: `src/services/malware-scan.service.ts`. Tests: `tests/integration/malware-scan.test.ts` (against a fake clamd that speaks the real protocol; real ClamAV was not run on the development machine).

## 1. What it is

Optional scanning with **ClamAV**, which is free and open source and needs no paid account. It runs as the `clamav` service in `docker-compose.yml` under the `scanning` profile. The app talks to it with the clamd `INSTREAM` protocol over the compose network; clamd has no published port.

**It is off unless `CLAMAV_HOST` is set.** While it is off, files are not scanned at all and behave exactly as before (status `NOT_SCANNED`). That is a gap, not a protection.

## 2. Turning it on

1. In `.env`: `CLAMAV_HOST=clamav` (optionally `CLAMAV_PORT=3310`, `CLAMAV_TIMEOUT_MS=30000`).
2. `docker compose --profile scanning up -d` (starts `clamav` with the other services).
3. Wait until the signature download finishes (`docker compose logs -f clamav`, a few minutes on first start). Until clamd answers, member downloads of unscanned files return 503 and rebuttal document uploads are refused; nothing is lost.
4. Restart the app: `docker compose up -d app`.
5. Check: upload a harmless file as a test member, confirm it downloads and that `MemberFile.scanStatus` is `CLEAN`. Optionally upload the standard EICAR test file (https://www.eicar.org) and confirm it is refused or removed. Do this on staging, not with real member accounts.

Resources: ClamAV needs about 1.5 GB of RAM for its signatures, plus disk for `clamav_db`.

## 3. What happens when it is on

| File | When it is scanned | If infected | If the scanner cannot be reached |
|---|---|---|---|
| Member files (UploadThing) | Right after upload (`onUploadComplete`), because files go straight from the browser to UploadThing and the server first sees them there. If that scan did not happen, on first download | Deleted from UploadThing, soft-deleted, status `INFECTED` with the signature name, audit action `FILE_MALWARE_DETECTED`. Downloads answer 403 | Status `ERROR`. Download answers 503 and retries the scan next time. Not lost |
| Sharing member files | A file must be `CLEAN` before it can be added to a share link (409 otherwise). Share downloads use the same gate as member downloads | Share download answers 403 | Share download answers 503 |
| Rebuttal documents (Cloudinary) | On the server, **before** the file is sent to Cloudinary | Refused with a message; nothing is stored; audited (`FILE_MALWARE_DETECTED`, target `RebuttalUpload`) | Refused ("could not be checked, try again"), nothing stored: fails closed |

Files already stored before scanning was switched on are `NOT_SCANNED`; each is scanned the first time it is downloaded.

## 4. Known limits

- **Member files are briefly on UploadThing before they are scanned.** UploadThing has no scan-before-store hook in this setup. The file is not downloadable or shareable through the app until it is `CLEAN`, and an infected file is deleted within seconds, but it did reach the provider.
- **Rebuttal documents already on Cloudinary** from before this change are not scanned retroactively (they are served only to their author and moderators, and only as re-rendered, marked PDFs).
- **ClamAV catches known malware.** It does not catch targeted or new threats, and it does not make a document safe to open. Files are still served with `Content-Disposition` and a strict CSP (`src/services/file-storage.service.ts`), and only PDF, Word and image types are accepted.
- **Signature freshness**: the `clamav/clamav` image updates signatures itself (freshclam). Watch `docker compose logs clamav` for update failures.
- **Two concurrent uploads** are each scanned independently; nothing is shared between them.

## 5. Options that were not chosen (for the record)

| Option | Cost | Why not now |
|---|---|---|
| ClamAV in Docker (chosen) | Free; RAM | Needs an extra container to run |
| Provider-side scanning (e.g. a Cloudinary add-on, or a storage provider that scans on upload) | Paid add-on or plan | Requires a paid account; not available without the client's decision |
| Cloud malware-scanning APIs (e.g. VirusTotal) | Free tier is non-commercial only and shares files with third parties | Uploads member documents to a third party: not acceptable for private compliance files |
| Scanning in the browser before upload | Free | Cannot be trusted: the client controls the browser |

## 6. What a person must confirm

- That scanning is switched on in production (`CLAMAV_HOST` set, `clamav` service healthy), or a written decision to run without it.
- A staging test with the EICAR test file, with the date and result.
