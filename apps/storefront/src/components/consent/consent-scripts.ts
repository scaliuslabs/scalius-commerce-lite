// The consent banner's inline scripts (audit spec §3.10, lead decision D6).
//
// CONSENT BOOT (head, before every tag and the Partytown bootstrap): reads the
// buyer's stored choice (`scalius_consent`) and Global Privacy Control, falls
// back to the page market's regime, publishes `window.__scaliusConsent`, gives
// Google its Consent Mode v2 defaults before any tag, and marks <html> when
// the banner must show, so it paints with the page (no flash, no shift).
//
// CONSENT RUNTIME (after the banner): the buttons, the stored choice, Consent
// Mode updates. Revoking stops the pixels this page started
// (`fbq('consent','revoke')`, `ttq.revokeConsent()`); a page that never
// started them calls nothing, and the next page never loads what was refused.
// The cookies a refused category left (`_fbp`, `_ga`) are deleted at once, and
// on any later page that still finds them.
//
// HELD CODE (before the runtime, only on a page that has some): pixels and
// custom code are rendered inside `<template data-scalius-consent="<category>">`
// (lib/analytics-script-delivery.ts) and reach the page only once their
// category is granted (a Google tag once measuring or marketing is), in the page's order: an inline script that uses the file
// before it (`<script src="w.js"></script><script>Widget.init()</script>`)
// waits for that file, as it does on a page.
//
// All are cached per market: the HTML never depends on the cookie.
import {
  CLICK_ID_COOKIE_MAX_AGE_SECONDS,
  CONSENT_CATEGORY_COOKIES,
  CONSENT_COOKIE,
  CONSENT_COOKIE_MAX_AGE_SECONDS,
  type ConsentRegime,
} from "@scalius/shared/tracking-consent";
import { serializeJsonForInlineScript } from "@/lib/safe-json";

export const CONSENT_BANNER_ID = "scalius-consent";

/** The head script. `regime` is the page market's; `google` adds Consent Mode defaults. */
export function consentBootScript(regime: ConsentRegime, options: { google: boolean }): string {
  const google = options.google
    ? 'var p=function(v){return v?"granted":"denied"};w.dataLayer=w.dataLayer||[];' +
      'w.gtag=w.gtag||function(){w.dataLayer.push(arguments)};' +
      'w.gtag("consent","default",{ad_storage:p(c.marketing),analytics_storage:p(c.analytics),ad_user_data:p(c.marketing),ad_personalization:p(c.marketing),wait_for_update:500});' +
      'w.gtag("set","ads_data_redaction",!c.marketing);'
    : "";
  return (
    "!function(w,d,R){" +
    `var m=/(?:^|; )${CONSENT_COOKIE}=v1-a([01])-m([01])-s([01])/.exec(d.cookie),` +
    'o=R!=="opt_in",g=w.navigator&&w.navigator.globalPrivacyControl===true,' +
    'c=m?{analytics:m[1]==="1",marketing:m[2]==="1",saleOfData:m[3]==="1",source:"banner"}:{analytics:o,marketing:o,saleOfData:o,source:"default"};' +
    'if(g&&(c.marketing||c.saleOfData)){c.marketing=false;c.saleOfData=false;c.source="gpc"}' +
    "c.regime=R;c.stored=!!m;w.__scaliusConsent=c;" +
    google +
    'if(!m&&R!=="link_only")d.documentElement.setAttribute("data-consent-banner","")' +
    `}(window,document,${serializeJsonForInlineScript(regime)});`
  );
}

/**
 * Runs the code a page holds (pixels, custom code) once a category is granted.
 * Rendered before the runtime, only on a page that holds some.
 */
export const CONSENT_HELD_CODE_SCRIPT =
  "!function(w,d){" +
  "var C=function(k){return w.__scaliusConsentAllows(k)};" +
  // Held code runs as the page would have run it: one piece after the other. A script this one
  // puts on the page never blocks by itself, so what follows an external file waits here until
  // that has loaded or failed; one marked async is waited for by nobody, a deferred one and a
  // module run after the rest of their code.
  "var started={},jobs=[],busy=false,next=function(){busy=false;var j=jobs.shift();if(j){busy=true;j(next)}}," +
  "add=function(j){jobs.push(j);if(!busy)next()}," +
  "place=function(t,k,done){if(!t.isConnected)return done();if(!C(k)){started[k]=false;return done()}" +
  "var f=d.importNode(t.content,true),now=[],late=[];" +
  'f.querySelectorAll("script").forEach(function(s){var m=d.createComment(""),free=s.hasAttribute("async"),' +
  "x={s:s,m:m,wait:!free&&s.hasAttribute(\"src\")&&(!s.type||s.type===\"module\"||/javascript/i.test(s.type))};" +
  's.replaceWith(m);(!free&&(s.type==="module"||x.wait&&s.hasAttribute("defer"))?late:now).push(x)});' +
  "t.replaceWith(f);var all=now.concat(late),go=function(){var x=all.shift();if(!x||!C(k))return done();" +
  'if(x.wait){x.s.async=true;x.s.addEventListener("load",go);x.s.addEventListener("error",go)}' +
  "x.m.replaceWith(x.s);x.wait||go()};go()};" +
  // The categories' tags in the page's order; Partytown looks for its own after them.
  "w.__scaliusHeldCode=function(ks,s){started=s;" +
  'd.querySelectorAll("template[data-scalius-consent]").forEach(function(t){var k=t.getAttribute("data-scalius-consent");' +
  "if(ks.indexOf(k)>=0)add(function(done){place(t,k,done)})});" +
  'add(function(done){w.dispatchEvent(new CustomEvent("ptupdate"));done()})}' +
  "}(window,document);";

/** The runtime script: buttons, cookie, Consent Mode updates and the start of what waits for a category. */
export const CONSENT_RUNTIME_SCRIPT =
  "!function(w,d){" +
  `var B=d.getElementById(${serializeJsonForInlineScript(CONSENT_BANNER_ID)});if(!B)return;` +
  'var P=d.getElementById("scalius-consent-choices"),M=d.querySelector("[data-consent-manage]"),' +
  'secure=location.protocol==="https:"?"; Secure":"",' +
  "C=function(){return w.__scaliusConsent||{analytics:false,marketing:false,saleOfData:false}};" +
  // "google" is a tag for measuring and for ads alike: either yes starts it, and Consent Mode tells it which.
  'var A=w.__scaliusConsentAllows=function(k){var c=C();return k==="google"?!!(c.analytics||c.marketing):!!c[k]};' +
  // The categories' own once: held code (CONSENT_HELD_CODE_SCRIPT, on a page that has any), then the click ids.
  "var started={},start=function(ks){ks=ks.filter(function(k){return A(k)&&!started[k]});if(!ks.length)return;" +
  "ks.forEach(function(k){started[k]=true});w.__scaliusHeldCode&&w.__scaliusHeldCode(ks,started);" +
  // Click ids kept from the landing URL become first-party cookies only with marketing.
  `if(ks.indexOf("marketing")<0)return;var ids=w.__scaliusClickIds||{};for(var name in ids){d.cookie=name+"="+encodeURIComponent(ids[name])+"; path=/; max-age=${CLICK_ID_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax"+secure}w.__scaliusClickIds={}};` +
  // A cookie is deleted only under the domain it was set for, which nobody can read: Meta sets the
  // site's own (`.shop.com` from www.shop.com), so the host and every parent are tried.
  `var clean=function(){var c=C(),R={marketing:${CONSENT_CATEGORY_COOKIES.marketing},analytics:${CONSENT_CATEGORY_COOKIES.analytics}},h=location.hostname.split(".");` +
  'd.cookie.split("; ").forEach(function(x){var n=x.split("=")[0],end=n+"=; path=/; max-age=-1";for(var k in R)if(!c[k]&&R[k].test(n)){' +
  'd.cookie=end;h.forEach(function(_,i){d.cookie=end+"; domain="+h.slice(i).join(".")})}})};' +
  // Hidden, the banner gives the focus back: to the link that opened it, else to the page's content.
  'var O,hide=function(){var inside=B.contains(d.activeElement);d.documentElement.removeAttribute("data-consent-banner");' +
  'var to=O||d.getElementById("main-content");inside&&to&&to.focus({preventScroll:!0});O=null};' +
  "var apply=function(c,store){" +
  'c.source="banner";c.regime=C().regime;c.stored=true;' +
  'if(w.navigator&&w.navigator.globalPrivacyControl===true&&(c.marketing||c.saleOfData)){c.marketing=false;c.saleOfData=false;c.source="gpc"}' +
  "w.__scaliusConsent=c;" +
  `if(store)d.cookie="${CONSENT_COOKIE}=v1-a"+(c.analytics?1:0)+"-m"+(c.marketing?1:0)+"-s"+(c.saleOfData?1:0)+"; path=/; max-age=${CONSENT_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax"+secure;` +
  'var p=function(v){return v?"granted":"denied"};' +
  'if(typeof w.gtag==="function")w.gtag("consent","update",{ad_storage:p(c.marketing),analytics_storage:p(c.analytics),ad_user_data:p(c.marketing),ad_personalization:p(c.marketing)});' +
  'start(["analytics","marketing","google"]);' +
  'if(c.marketing){try{typeof w.fbq==="function"&&w.fbq("consent","grant");w.ttq&&w.ttq.grantConsent&&w.ttq.grantConsent()}catch(e){}}' +
  // Revoke only tags this page started: under Partytown `fbq` is a forwarding stub even while the
  // pixel never ran, and a call it forwards reaches a worker with no `fbq` (a TypeError there).
  'else if(started.marketing){try{typeof w.fbq==="function"&&w.fbq("consent","revoke");w.ttq&&w.ttq.revokeConsent&&w.ttq.revokeConsent()}catch(e){}}' +
  "clean();hide();" +
  'w.dispatchEvent(new CustomEvent("scalius:consent",{detail:c}))};' +
  "var sync=function(){var c=C();if(!P)return;" +
  '["analytics","marketing","saleOfData"].forEach(function(n){var i=P.querySelector("input[name="+n+"]");if(i)i.checked=!!c[n]})};' +
  // The banner's buttons and the footer's "Your privacy choices".
  'd.addEventListener("click",function(e){var t=e.target&&e.target.closest&&e.target.closest("[data-consent-action]");if(!t)return;' +
  'var a=t.getAttribute("data-consent-action");' +
  'if(a==="accept")apply({analytics:true,marketing:true,saleOfData:true},true);' +
  'else if(a==="reject")apply({analytics:false,marketing:false,saleOfData:false},true);' +
  'else if(a==="manage"){sync();if(P){P.hidden=!P.hidden;M&&M.setAttribute("aria-expanded",String(!P.hidden));P.hidden||(P.querySelector("input:not([disabled])")||P).focus()}}' +
  'else if(a==="save"&&P){var v=function(n){var i=P.querySelector("input[name="+n+"]");return!!(i&&i.checked)};apply({analytics:v("analytics"),marketing:v("marketing"),saleOfData:v("saleOfData")},true)}' +
  'else if(a==="open"){O=t;d.documentElement.setAttribute("data-consent-banner","");sync();if(P){P.hidden=false;M&&M.setAttribute("aria-expanded","true")}var f=B.querySelector("button");f&&f.focus()}});' +
  'd.addEventListener("keydown",function(e){if(e.key==="Escape"&&d.documentElement.hasAttribute("data-consent-banner")&&C().stored)hide()});' +
  'd.querySelectorAll("[data-consent-action=open]").forEach(function(b){b.hidden=false});' +
  'clean();start(["analytics","marketing","google"])' +
  "}(window,document);";
