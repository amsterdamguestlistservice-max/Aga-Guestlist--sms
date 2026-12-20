# Google Play Console — listing for AGS

## Store listing
| Field | Value |
|---|---|
| App name (max 30) | Amsterdam Guestlist Service |
| Short description (max 80) | Guestlists, discounted tickets and tables for Amsterdam nightlife. |
| Category | Lifestyle (alt: Events) |
| Tags | Nightlife, Events, Tickets |
| Email | amsterdamguestlistservice@gmail.com |
| Website | https://www.amsterdamguestlistservice.website/app/ |
| Privacy policy | https://www.amsterdamguestlistservice.website/privacy |
| Package name | website.amsterdamguestlistservice.app |
| Price | Free, no ads, no in-app purchases |
| Countries | Netherlands (add more later) |

## Full description (max 4000)
Amsterdam Guestlist Service is your key to the best nights in Amsterdam.

See what's on tonight, this week and next, and get on the guestlist in one tap.

GET ON THE LIST
• Fill in your details once, then request any guestlist with a single tap
• Bringing friends? Add them to your request in seconds
• Get a notification the moment you are approved
• A reminder on the night, with the route and time
• Can't make it? Release your spot so someone else can go

NEVER MISS A NIGHT
• Every party in one place: tonight, this week and coming up
• Discounted tickets and table bookings for selected parties
• Add any night to your calendar or share it to your story
• Special New Year's Eve page with all the big nights

EARN AS YOU GO
• Collect points for every night you are on the list
• Climb from Bronze to VIP and unlock more perks
• Invite friends and both of you earn

THE BACKROOM
• A members-only chat for every party you are approved for
• Private messages with other members, with block and report built in

Your nights in Amsterdam, arranged.

AGS is for guests aged 18 and over. Some parties have a higher minimum age.

## Graphics (folder store-assets/)
- icon-512.png (512x512, 32-bit PNG)
- feature-graphic.png (1024x500)
- phone-1..4 (1080x1920 screenshots)

## App content
- Target audience: **18 and over** only (not designed for children)
- Ads: **No**
- Content rating (IARC questionnaire): social/user-generated content = yes (Backroom chat with block, report, moderation within 24 h); references to alcohol (nightlife) = mild; no gambling, no violence. Expect 18+/Mature.
- Government app: no · Financial features: no · Health: no · News: no
- Account deletion: in app (Account -> "Delete my account"). Web link for the form: https://www.amsterdamguestlistservice.website/support (section "How do I delete my account?"), also via email.

## Data safety form
Data collected, all **required for app functionality**, **not sold**, **not shared** with third parties for advertising:
| Category | Data | Purpose |
|---|---|---|
| Personal info | Name, email address, phone number, user IDs, other info (age, gender, Instagram handle) | App functionality, account management |
| Messages | Other in-app messages (Backroom chat) | App functionality |
| App activity | App interactions (taps on ticket and table links) | App functionality |
| Device or other IDs | Push notification token | App functionality (notifications) |
Not collected: location, financial info, health, contacts, photos/videos, audio, web browsing, crash logs or diagnostics, advertising data.
- Data encrypted in transit: **Yes** (HTTPS)
- Users can request deletion: **Yes** (in app and via support page)
- Service providers (processors, not "sharing"): Supabase (database/login), Vercel (hosting), Resend (email).

## Access for the reviewer (App access)
Login required. Give a demo account (separate email + password, approved request so the reviewer sees an approved night, points and Backroom). Reuse the iOS reviewer account if it exists.
Notes: same text as the iOS reviewer notes (guestlist service, no in-app purchases, tickets/tables via the venues' own shops, Backroom moderation, account deletion in app).

## Release path (new personal account)
1. Pay the one-off Play Console fee, verify identity (ID, phone, address).
2. Create the app, fill in the listing, app content and data safety above.
3. Upload the signed .aab (from PWABuilder) to a **closed test** track.
4. Closed test needs **12 testers opted in for 14 days in a row** before you can apply for production. Testers need a Gmail address and must install from the Play link.
5. Apply for production, Google reviews (often a few days).
6. After upload, Play shows the app-signing SHA-256 fingerprint. Put it in `.well-known/assetlinks.json` on the website so the app opens fullscreen without the browser bar.
