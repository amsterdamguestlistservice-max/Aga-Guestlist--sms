# AGS — Android app (Google Play)

A Trusted Web Activity (TWA) around the live web app at
https://www.amsterdamguestlistservice.website/app/. Web changes reach Android users
right away; a new upload is only needed when this folder changes.

- Package name: `website.amsterdamguestlistservice.app` · Display name: **AGS**
- Push notifications: the web app's own web push, shown as AGS notifications
  (DelegationService). No Firebase needed.
- Digital Asset Links: `/.well-known/assetlinks.json` at the site root must list the
  SHA-256 of the upload key **and** of the Google Play app signing key
  (Play Console → Test and release → App integrity), or the app shows a browser bar.

## Build
Push to the `android-twa` branch (or run the workflow by hand). GitHub Actions builds
`android-app/dist/ags-unsigned.aab`. Sign it with the upload key (kept outside this repo):

```bash
jarsigner -keystore ags-upload-key.jks -signedjar ags-release.aab \
  android-app/dist/ags-unsigned.aab ags-upload
```

Upload `ags-release.aab` in Play Console. For every new upload, raise `versionCode`
(and `versionName`) in `app/build.gradle`.

## First release on a new personal Play account
Run a closed test with at least 12 testers, opted in for 14 days in a row, then apply
for production access.
