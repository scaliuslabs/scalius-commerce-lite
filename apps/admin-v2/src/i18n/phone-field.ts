// The words of a phone field (AdminPhoneInput, lib/admin-phone): apart from ./forms, which every form loads.
import { defineMessages } from "./index";

export const phoneFieldMessages = defineMessages({
  en: {
    phoneRequired: "Add a phone number.",
    phoneInvalid: "Enter a mobile number like 01712345678, or a full number with its country code, like +44 20 7946 0958.",
    phoneCodeMissing: "Choose the number's country, or start it with + and the country code.",
    phoneCountry: "Country code",
  },
  bn: {
    phoneRequired: "ফোন নম্বর দিন।",
    phoneInvalid: "01712345678-এর মতো মোবাইল নম্বর, বা দেশের কোডসহ পুরো নম্বর দিন, যেমন +44 20 7946 0958।",
    phoneCodeMissing: "নম্বরের দেশ বেছে নিন, বা + আর দেশের কোড দিয়ে শুরু করুন।",
    phoneCountry: "দেশের কোড",
  },
});
