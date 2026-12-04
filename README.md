# AliExpress Unshittified – the AliExpress website, fixed

Replaces AliExpress's home, search, product, cart and order pages with one full-page app in AliExpress's colours that shows what you actually pay. It keeps AliExpress's own addresses (`/w/wholesale-….html`, `/item/….html`, `/p/shoppingcart/index.html`, `/p/order/index.html`), so links, bookmarks, reload and Back work as usual.

> **Disclaimer.** AliExpress Unshittified is not affiliated with or endorsed by AliExpress or Alibaba, and it was created with Claude
> (Anthropic's AI coding assistant). It runs in your browser on AliExpress's own pages and calls AliExpress's web endpoints the way
> those pages do. They are undocumented and can change without notice. Use it at your own risk, and check AliExpress's order page
> before you place an order.

- **Search** sorted by **total** = price + shipping to your country + import charges (estimated). Filters on the left:
  - **I need**: a variant such as `1m`, `2pcs` or `60W`; every listing is priced for that variant.
  - **Price of**: the cheapest or the typical variant (avoids "bait" listings whose cheapest variant is an accessory).
  - **Hide ads** (off by default: AliExpress now labels nearly every result "Werbeanzeige"; cards show an **Ad** badge), **Choice only**, **Free shipping**, **No import charges** (EU warehouse).
  - **Max total**, **Rating**, **Category**.
  - **Matches first**: when AliExpress has only a few listings for a search, it fills the results with other ones, without marking them. A search for "pinecil 2" returned 4 Pinecils among 120 results. When only a block of titles at the top of AliExpress's order contains a search word, the app shows those first and the rest in a section below. **Mix them in** puts everything in one list again. The rest can still hold the same kind of product under another name (no-name clamps for "wago 221").
- **Product page**: photos, variant chips (sold-out ones greyed), quantity, and the cost breakdown. Signed in, it is **AliExpress's exact checkout price** for that variant and quantity (marked **exact**): bulk prices, free Choice shipping and the import charges as AliExpress charges them.
  - **Same product, other sellers** below it: listings with the same or a very similar photo, priced for your variant, sorted by total, with the difference to this one.
- **List**: a local compare list, grouped by parcel (the way AliExpress ships it) or by category (to see which items share an import charge: once per customs group and parcel). The Choice group shows how far you are from free shipping. The total is AliExpress's exact checkout price for ordering the whole list at once.
- **Cart**: your real AliExpress cart, grouped by parcel or by category like the list, with the import charges of the ticked items in each parcel. Tick items and see the **exact** total for them, import charges included (AliExpress's own cart shows an "approximate total" without them). **Check out** opens AliExpress's order page for exactly the ticked items.
  - **−/+**, typing a quantity, and **Remove** change your real AliExpress cart, the same way AliExpress's own cart page does. Remove asks first.
- **Orders**: your 10 latest orders with status, items and totals, **Details & tracking** (AliExpress's page) and **Buy again** (opens the product here, priced against other sellers).

- **Account**: **Sign in** opens AliExpress's own sign-in page and brings you back. The app never sees your password.
- **Checkout** happens on AliExpress's own order page:
  - **Buy now** (product page, or per line in the list) opens it with that variant, quantity and shipping method.
  - **Check out** in the cart opens it with the ticked cart items.
  - **Add to cart** puts the variant into your real AliExpress cart. **Add all to cart & check out** in the list puts every line there and opens the cart.
  - Nothing is ordered until you press **Place order** there.

## Install (Chrome extension, unpacked)

1. Get the files: **Code → Download ZIP** on GitHub and unzip it, or `git clone` this repository.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. **Load unpacked** → choose the folder with `manifest.json` in it.
4. Open AliExpress on your **local site**, e.g. `https://de.aliexpress.com/` (not `www.aliexpress.com`).
   Prices and shipping use the request library AliExpress loads only on the localized sites; on `www` the app shows a link to switch.

To update, replace the files (or `git pull`), press the **reload** arrow on the extension's card in `chrome://extensions`, then reload the AliExpress tab.

**Userscript instead:** Violentmonkey or Tampermonkey can run [`aliexpress-helper.user.js`](aliexpress-helper.user.js) as it is (Tampermonkey in Chrome also needs **Allow User Scripts** in its extension details).

Ship-to country, currency and language come from your AliExpress settings: **Original site** → the flag menu at the top.

## Install on iPhone (Safari)

The same script runs in Safari on iPhone and iPad through the free **Userscripts** app:

1. Install **Userscripts** (by Justin Wasack) from the App Store, open it and choose a folder for your scripts, e.g. *iCloud Drive › Userscripts*.
2. Put [`aliexpress-helper.user.js`](aliexpress-helper.user.js) into that folder. From Windows: upload it on icloud.com (iCloud Drive), or save it to OneDrive and on the iPhone use *Files › Share › Save to Files*.
3. *Settings › Apps › Safari › Extensions › Userscripts* (iOS 17: *Settings › Safari › Extensions*): turn it on and allow it on `aliexpress.com`.
4. Open `https://de.aliexpress.com/` in Safari. If Safari asks, tap the extension icon in the address bar and allow Userscripts on this site.

To update, replace the file in the folder. It works on AliExpress's mobile pages as well. Links from other apps may open the AliExpress app instead of Safari, so start from a bookmark or the address bar.

On a phone, search filters are behind **Filters**, and Settings is the **⚙** button. The layout was checked at 375 and 390 px wide, but not yet on a real iPhone.

## Use

- **Search** in the top bar, or open any AliExpress search, product or cart link: the app takes over.
- **Original site** (top right) shows the same page on normal AliExpress. In the cart, **Original cart** does the same, e.g. to change an item's variant. Other AliExpress pages (checkout, stores, account) stay as they are, with a **Unshittify** button bottom right.
- Press <kbd>/</kbd> to jump to the search box.
- **⚙ Settings → Appearance**: **Dark** (the default), **Light**, or **Like the device**.
- **Check price** on a card loads its real shipping and variant prices. **Check 10 more** does that for the next listings.
- **+ List** adds the listing (the variant that matches **I need**, or the cheapest). On a product page **+ Add to compare list** adds the selected variant and quantity.

### What the numbers mean

| Shown | Meaning |
|---|---|
| Total **exact** | AliExpress's own checkout calculation for exactly this order: the total its order page shows. Needs you to be signed in. |
| Total **estimate** | Our estimate while the exact price loads, or when you're signed out. |
| `7,05 €` in search | Checked: product details loaded (variant price, cheapest shipping to you, import-charge estimate). |
| `≈ 6,36 €` in search | From the search result: cheapest variant + known shipping (free, or the usual Choice fee below the threshold) + import charges. |
| `≥ 4,28 €` in search | From the search result, shipping not known yet: a lower bound. |

Product details load **one at a time with a pause**, and only for listings that can still beat the cheapest checked total.

If AliExpress shows its **slider or robot check**, solve it. It appears on top of the app, and loading continues by itself. Many product requests in quick succession trigger it.

## Import charges

The exact figures come from the request AliExpress's order page makes when it opens (`mtop.aliexpress.checkout.renderOrder`). It prices an order without placing it. Checked on 4 Dec 2026, shipping to AT in USD:

**About 6.36 $ once per customs group (HS code) in each parcel.** All Choice items travel as one parcel, even from different stores; every other store sends its own parcel. AliExpress's own checkout text says the same: "Charged once per product category (HS code)". That matches the EU's flat duty per item category and parcel (since 1 July 2026).

AliExpress's categories are not HS codes: several of them can share one. Its two cable categories (440504 and 100000356) are charged once together, for example. AliExpress doesn't say which item has which HS code, so the app **learns it from the exact checkout price**. When the list's exact import charges are lower than the estimate, it prices pairs of the list's items on their own (two items, nothing ordered): one charge means the same customs group, two mean different ones. It remembers this in the browser (`aeh:tariff`).

Test orders, 4 Dec 2026 (the app's estimate matches all of them):

| Order | Import charges |
|---|---|
| 1 item, or 3 pieces of it | 1 charge (6.36 $) |
| relay + PD trigger: one store, same category | 1 |
| relay + an item of another category from the same store | 2 |
| tester (Choice) + relay (other store), same category | 2 (two parcels) |
| same category from 3 different non-Choice stores | 3 (three parcels) |
| same category from 3 different Choice stores | 1 (AliExpress lists 3, then an "import charge reduction") |
| two Choice cables from two cable categories | 1 (same HS code) |
| the two cables + a third Choice category | 2 |
| tester + an item from a neighbouring measuring category | 2 |
| 3 Choice cables (both cable categories) + relay + trigger + 1 item from a third store | 3 |
| 1 item from a Polish warehouse | none |

- **List:** **Group by Parcel** shows each parcel with its customs groups and charges. **Group by Category** puts each customs group together and says whether its items share one charge (same parcel) or pay once per parcel. Same colour = same customs group. The box under the total lists the charges parcel by parcel and says whether AliExpress's checkout agrees; if not, the app checks which categories AliExpress charges together and corrects itself.
- **Category names:** AliExpress's search no longer lists category names and its product data only has ids, so unnamed categories show as **Category A, B …** (or `#id` in search). Click a category chip in the list or cart to name it; the name is kept in this browser.
- **"3+ saves import charges"** is AliExpress's own label ("3+ kaufen, Einfuhrabgaben sparen"): Choice items of the same customs group in one order share one charge. AliExpress shows that as "AliExpress import charge reduction" at checkout.
- Where no exact price is available (search results, signed out, while loading), the app estimates **6.36 per customs group and parcel** outside EU warehouses. In search that is what the item costs ordered alone. Change **Import charges** in Settings if your checkout shows something else.
- **Search:** **Max total** and the sort use the total including that estimate. **Sort → Category** puts listings of the same customs group together (biggest first, cheapest first inside), with a colour dot per group. **No import charges (EU warehouse)** keeps listings that ship from inside the EU (ship-from AT/DE/ES/PL …); they pay no import charges (checked).
- **Cart:** the same **Group by Parcel / Category** (one setting for list and cart) and the same box under the total, for the ticked items. The "shipped by AliExpress" group is one parcel, and every other store in "shipped by global sellers" is its own parcel. The cart loads the categories it doesn't know yet (product details, one at a time, kept for 6 hours). Until then those products count on their own.
- **VAT:** 20 % for AT is already included in AliExpress prices (IOSS).

## Limits

- Same photo or high image similarity does **not** prove the same product. Check title, specs and reviews before buying.
- Search totals use the cheapest shipping option for one piece; the exact price on the product page, list and cart replaces them.
- Changing a cart item's variant stays on AliExpress's own cart page (**Original cart**). Ticking items in the app's cart doesn't change which items AliExpress has ticked.
- AliExpress keeps some cart items (usually unavailable ones) on a second page; the app's cart links to them.
- The app calls AliExpress's own endpoints the same way its pages do, so a site update can break it.
- Everything stays in this browser (localStorage). Product details are cached for 6 hours, exact prices for 5 minutes.

## Development

Everything is in one file, [`aliexpress-helper.user.js`](aliexpress-helper.user.js). It is both the userscript and the extension's content script (`manifest.json` runs it in the page's own context, at document start). It needs no build step and no dependencies.

`node dev/serve.js` serves the script on `http://127.0.0.1:8765/aliexpress-helper.user.js`, for loading a changed version into an open AliExpress tab without reloading the extension.

## License

[MIT](LICENSE)
