import { Link } from 'react-router-dom';
import { ArrowRight, Activity } from 'lucide-react';
import { PROBLEMS, STATUSES, STEPS } from './connectGuideContent.js';

const CODE_SCRIPT = '<script defer src="https://YOUR-PBURLS-ADDRESS/api/tracking/script.js"\n        data-site="YOUR-SITE-KEY" data-consent="granted"></script>';

export default function ConnectWebsiteGuide() {
  return <section className="help-card help-guide" id="connect-website" aria-labelledby="connect-website-title">
    <Activity size={25} />
    <h2 id="connect-website-title">Measure time and problems on your own website</h2>
    <p>Every short link gets <strong>Basic analytics</strong> automatically, with nothing to install. <strong>Advanced analytics</strong> goes further: how long visitors stay on each page of your website, how far they scroll, and the problems they hit, such as slow pages, errors, broken images and buttons that do nothing.</p>
    <p>A short link can only see the click. Time on your pages can only be measured by a small tracker running on your own website, so Advanced is for websites <strong>you own or manage</strong>. You connect a website <strong>once</strong>; every link to it is then covered with no further setup.</p>

    <div className="help-callout"><strong>Before you start</strong><ul>
      <li>The website is yours, and its addresses start with https://.</li>
      <li>You can add a DNS record where your domain is managed (your domain provider or hosting dashboard).</li>
      <li>You can add a script to the website, or you use WordPress or Google Tag Manager.</li>
      <li>You have a cookie or analytics consent banner, or can add one. Tracking must start only after a visitor agrees.</li>
    </ul></div>

    <h3>Step by step</h3>
    <ol className="help-steps">
      {STEPS.map(([title, text], index) => <li key={title}><strong>{title}</strong><span>{text}</span>
        {index === 3 && <ol className="help-substeps" type="a">
          <li>Sign in to the place where you manage your domain’s DNS (GoDaddy, Namecheap, Cloudflare, your hosting panel, and so on).</li>
          <li>Add a new record of type <code>TXT</code> using the Name and Value shown, and save it.</li>
          <li>Wait a few minutes (sometimes longer), then press <strong>Verify ownership</strong>.</li>
          <li>When it says verified, you are ready for the next step. The record can stay in place.</li>
        </ol>}
      </li>)}
    </ol>

    <h3>Choose how to install the tracker</h3>
    <div className="help-methods">
      <div><strong>A. Script tag (any website)</strong>
        <p>Choose “Add a script tag” and press Copy. Paste it into the page template so it appears on every page. It should be added only after a visitor accepts analytics, which is what <code>data-consent="granted"</code> stands for. The panel fills in your real address and site key:</p>
        <pre className="help-code">{CODE_SCRIPT}</pre></div>
      <div><strong>B. WordPress plugin</strong>
        <ol><li>Choose “WordPress plugin” and press Download WordPress plugin.</li><li>In WordPress open Plugins → Add New → Upload Plugin, choose the file, install and activate it.</li><li>Link your consent plugin: it should call <code>window.PBUrlsTracking.start()</code> once a visitor accepts, or use the <code>pburls_consent_granted</code> filter. Signed-in WordPress users are not tracked.</li></ol></div>
      <div><strong>C. Google Tag Manager</strong>
        <ol><li>Choose “Google Tag Manager” and press Copy tag code.</li><li>In Tag Manager create a tag of type Custom HTML and paste the code.</li><li>Set its trigger to your “consent granted” or “analytics accepted” trigger, not “All pages”.</li><li>Press Submit/Publish in Tag Manager. Changes do not go live until you publish.</li></ol></div>
    </div>

    <h3>What the badge means</h3>
    <dl className="help-statuses">{STATUSES.map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>

    <h3>If something does not work</h3>
    <div className="help-problems">{PROBLEMS.map(([title, text]) => <details key={title}><summary>{title}</summary><p>{text}</p></details>)}</div>

    <h3>Optional: get more detail</h3>
    <p>Add <code>data-pb-section="pricing"</code> to a part of a page to see how long visitors spend on it, and <code>data-pb-label="buy-button"</code> to a button so problems are reported under a readable name. To count a goal, such as a sign-up, call <code>window.PBUrlsTracking.goal('signup')</code>. Never put names, emails or other personal details in these labels.</p>

    <h3>Privacy</h3>
    <p>The tracker starts only after a visitor consents and does nothing for visitors using Do Not Track or Global Privacy Control. It records page paths (never the part after a “?”), active time, scroll depth, load time and anonymised error messages. It does not record what visitors type, and error messages are stripped of emails, web addresses and long numbers. Your data is kept separate from every other customer’s.</p>
    <Link to="/dashboard">Open my links<ArrowRight size={15} /></Link>
  </section>;
}
