// ClassClaim settings. Leave supabaseUrl empty to run in demo mode.
window.CLASSCLAIM_CONFIG = {
  appName: "ClassClaim",
  supabaseUrl: "https://wfyjuogsigboldoeuwem.supabase.co",
  supabaseAnonKey: "sb_publishable_6m3fqArZ1ZI1H0ni5etPKQ_OXXKHQMI", // publishable key (safe to publish)
  scheduleName: "Monon Community Center · Group Fitness",
  scheduleUrl: "https://www.supersaas.com/schedule/Monon_Community_Center/Group_Fitness_Schedule",
  timeZone: "America/Indiana/Indianapolis",
  // Venmo username (without the @) for the optional "Support ClassClaim" item in the account menu.
  // Leave empty to hide it.
  venmoUser: "Benjamin-Borne-6",
  // Evening summary email (sent through Resend from hello@classclaim.cc).
  emailNotices: true,
  // Shown on the "How it works & privacy" page. Leave empty to hide (needs a real inbox).
  contactEmail: "hello@classclaim.cc",
  // Most weekly auto-books one member can have (must match weekly_limit() in the database).
  weeklyLimit: 4,
  // Most in all, including classes that rarely fill and don't count toward the limit above
  // (must match app_settings.total_limit).
  totalLimit: 15,
  // "More from Ben" in the account menu. Add an app or site here (icon: 192px, in icons/apps/); an empty list hides the item.
  // soon: true shows it as "Coming soon", without a link. inviteOnly: true adds an "Invite only" label.
  otherApps: [
    { name: "Found a Penguin", icon: "icons/apps/found-a-penguin.png", url: "https://foundapenguin.com/",
      text: "Little 3D-printed penguins get hidden, found and carried around the world. See where they've been." },
    { name: "Two Sugars", icon: "icons/apps/two-sugars.png", url: "https://2sugars.benborne.net/", inviteOnly: true,
      text: "A book for two of the coffee shops around you: find them, try them, and keep what you loved." },
    { name: "Borne to Bake", icon: "icons/apps/borne-to-bake.png", url: "https://bornetobakebakery.com/",
      text: "A home bakery in Carmel making custom cakes, cupcakes, cookies and pies to order." },
  ],
  // Color groups used by the schedule (the number SuperSaaS gives each class).
  formats: {
    1: { label: "Cardio", color: "#e5484d" },
    2: { label: "Mind/Body", color: "#30a46c" },
    4: { label: "Strength", color: "#8e4ec6" },
    10: { label: "Aqua", color: "#0d9b8a" },
    14: { label: "Seniors", color: "#e2a336" },
  },
};
