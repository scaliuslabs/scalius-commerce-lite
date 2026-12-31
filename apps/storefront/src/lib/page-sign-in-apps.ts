import { readSignInApps, type SignInApp } from "./sign-in-apps";

/** The sign-in apps the page's layout names (the sign-in dialog offers them). */
export function signInApps(): SignInApp[] {
  return typeof window === "undefined" ? [] : readSignInApps(window.__SIGN_IN_APPS__);
}
