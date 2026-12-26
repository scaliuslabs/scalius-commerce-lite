import { defineMessages } from "./index";

/** What a role or a person may hold of an app: its use, and its own permissions with what each lets the app do for them. */
export const appPermissionMessages = defineMessages({
  en: {
    use: "Use {app}",
    useHelp: "Opens the parts of {app} that need no permission of their own.",
    lends: "Lets {app} do this for them:",
    sensitive: "Sensitive",
    waits: "Waits for the store owner",
    cannotGive: "You can only give access you have.",
    cannotGiveWaiting: "You can't give this now: what waits for the store owner is more than you may give.",
    denied: "Turned off for this person, even if a role gives it.",
    lendsOnly: "Only inside {app}. It gives them nothing elsewhere in the dashboard.",
  },
  bn: {
    use: "{app} ব্যবহার করা",
    useHelp: "{app}-এর যেসব অংশে আলাদা পারমিশন লাগে না, সেগুলো খোলে।",
    lends: "{app} তাঁদের জন্য এগুলো করতে পারবে:",
    sensitive: "সংবেদনশীল",
    waits: "স্টোরের মালিকের অপেক্ষায়",
    cannotGive: "আপনার যে অ্যাক্সেস আছে, শুধু সেটাই দিতে পারবেন।",
    cannotGiveWaiting: "এখন এটি দিতে পারবেন না: যা স্টোরের মালিকের অপেক্ষায় আছে, তা দেওয়ার অনুমতি আপনার নেই।",
    denied: "এই ব্যক্তির জন্য বন্ধ করা আছে, কোনো রোল দিলেও।",
    lendsOnly: "শুধু {app}-এর ভেতরে। ড্যাশবোর্ডের অন্য কোথাও এতে তাঁরা কিছু পান না।",
  },
});
