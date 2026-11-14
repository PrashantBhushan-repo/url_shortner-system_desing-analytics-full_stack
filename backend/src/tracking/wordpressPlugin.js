// A single-file WordPress plugin. It only prints the PBUrls script tag; the customer's own
// consent tool decides when tracking starts (the script waits for consent before measuring).
const php = value => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export function wordpressPlugin({ scriptUrl, siteKey }) {
  return `<?php
/**
 * Plugin Name: PBUrls Destination Analytics
 * Description: Adds the PBUrls tracker so short-link visits can be measured on this site, after visitor consent.
 * Version: 1.0.0
 */
if (!defined('ABSPATH')) { exit; }

add_action('wp_head', function () {
    if (is_admin() || is_user_logged_in()) { return; }
    // Start tracking from your consent tool with window.PBUrlsTracking.start(),
    // or return true from the 'pburls_consent_granted' filter once consent is known.
    $granted = apply_filters('pburls_consent_granted', false);
    printf(
        '<script defer src="%s" data-site="%s"%s></script>' . "\\n",
        esc_url(${php(scriptUrl)}),
        esc_attr(${php(siteKey)}),
        $granted ? ' data-consent="granted"' : ''
    );
}, 1);
`;
}
