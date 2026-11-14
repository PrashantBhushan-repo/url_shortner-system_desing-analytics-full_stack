export const STEPS = [
  ['Create a short link to a page on your website', 'Use a normal https:// address of your own site, for example https://www.yourshop.com/offer. Sign in, open Links, and shorten it. Basic analytics start straight away; nothing else is needed for those.'],
  ['Open the link’s Analytics and choose Advanced', 'In Links, open Analytics for that link and scroll to “Link tracking and destination engagement”. Under “Tracking level”, select Advanced.'],
  ['Press “Connect” for your website', 'The button shows your website’s name, for example “Connect yourshop.com”. Press it only if the website is yours. The www and non-www versions of a site count as one website. A subdomain such as shop.yourshop.com is a separate website and is connected on its own.'],
  ['Prove the website is yours with a DNS record', 'A small box shows a record with a Name, a Type (TXT) and a Value. Copy each exactly. Then:'],
  ['Install the tracker on your website', 'After ownership is verified, choose how you will add the tracker: a script tag, the WordPress plugin, or Google Tag Manager. Instructions for each are below.'],
  ['Test it', 'Open your short link in a new browser tab, accept the analytics choice on your website, click through two or three pages, and wait about 30 seconds. Reload the link’s Analytics page. The badge should read “Advanced analytics active”.'],
];

export const STATUSES = [
  ['Basic analytics active', 'Normal tracking is on: clicks, referrers, devices, locations and redirect speed. Nothing to install.'],
  ['Website connection required', 'You chose Advanced but a step is missing. The message under the tracking level names it: connect the website, verify the DNS record, or install the tracker.'],
  ['Advanced analytics active', 'Your website is verified and its tracker has been seen recently. Time on page and visitor problems are being collected.'],
  ['Tracking disabled', 'You chose Off. Nothing is recorded for this link.'],
];

export const PROBLEMS = [
  ['“Verify ownership” says the record was not found', 'DNS changes can take from a few minutes to a few hours. Check that the Name and Value match exactly, with no extra spaces or quotes. Many providers (GoDaddy, Namecheap, Cloudflare) want only the part before your domain, such as _pburls-challenge, because they add the domain themselves. Then try Verify again.'],
  ['I do not control the website (for example someone else’s site)', 'You cannot connect it, and that is by design: only the website’s owner can add the DNS record, so nobody can measure a site they do not control. Your link stays on Basic analytics, which still shows every click, where it came from, the device and approximate place. Ask the site owner to follow this guide if you need page-level data.'],
  ['The status stays on “Website connection required” after I installed the tracker', 'The badge turns active once the tracker has loaded on your site for a visitor who accepted analytics. Open the short link yourself, accept the choice, and wait a minute. Also check that the script is on every page, that the page is served over https://, and that your cookie banner starts it only after consent.'],
  ['The report is empty', 'Only visitors who clicked your short link, arrived on a connected website and accepted analytics are measured. Visitors who use Do Not Track or Global Privacy Control are never measured. Visits that did not come through the short link are not included.'],
  ['The Connect button is not available', 'The link’s destination must be a public https:// address (http://localhost is allowed for development). Edit the link’s destination if it points elsewhere.'],
  ['My link goes to a different website than the one I connected', 'Tracking follows the address of the link’s destination. If the page redirects to another domain, connect the domain visitors actually land on.'],
];

export const connectGuideText = [
  'connect website advanced analytics time on page tracker dns txt record verify wordpress google tag manager script consent quick exits rage clicks',
  ...STEPS.flat(), ...STATUSES.flat(), ...PROBLEMS.flat(),
].join(' ');
