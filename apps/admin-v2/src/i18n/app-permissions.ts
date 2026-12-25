import { defineMessages } from "./index";

/** What a role or a person may hold of an app: its use, and its own permissions with what each lets the app do for them. */
export const appPermissionMessages = defineMessages({
  en: {
    use: "Use {app}",
    useHelp: "Opens the parts of {app} that need no permission of their own.",
    lends: "Lets {app} do this for them:",
    sensitive: "Sensitive",
    lendsOnly: "Only inside {app}. It gives them nothing elsewhere in the dashboard.",
  },
  bn: {
    use: "{app} ব্যবহার করা",
    useHelp: "{app}-এর যেসব অংশে আলাদা পারমিশন লাগে না, সেগুলো খোলে।",
    lends: "{app} তাঁদের জন্য এগুলো করতে পারবে:",
    sensitive: "সংবেদনশীল",
    lendsOnly: "শুধু {app}-এর ভেতরে। ড্যাশবোর্ডের অন্য কোথাও এতে তাঁরা কিছু পান না।",
  },
});
