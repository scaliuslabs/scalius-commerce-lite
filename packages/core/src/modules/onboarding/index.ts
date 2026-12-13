// Onboarding domain: the store setup step after the first admin exists
// (country, currency, language, time zone, units). It composes settings,
// platform and markets writes into one guarded batch, so it sits above them;
// its optional sample catalog is the product import (store-transfer) plus a
// record of what it created, emptied through the product trash (product-admin).
export * from "./sample-catalog.service";
export * from "./setup-guide.service";
export * from "./store-setup.service";
