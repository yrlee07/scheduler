// Phone / web version settings. Both IDs are public app identifiers (not passwords):
//  msClientId     — Microsoft Entra app registration (SPA, redirect = this site's address), for OneDrive
//  googleClientId — Google Cloud OAuth client of type "Web application" (JavaScript origin = this site)
// Leave them empty to keep the web version on this device only.
window.SCHED_CONFIG = {
  msClientId: "0b97c1b6-3be9-44bb-9bd7-04db24417fe8",
  msTenant: "consumers",
  googleClientId: "342386091551-phhndcl0m4epn2s8rnrl772p8a9m9l8q.apps.googleusercontent.com",
};
