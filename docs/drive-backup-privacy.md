# Google Drive backup: privacy

`tlda-archive` is the name Google shows when a tlda installation is connected
to Google Drive for backups. The person who runs the installation connects
their own Drive account.

- **What it can reach:** only the files it creates in that Drive. It asks Google
  for the `drive.file` permission, which does not include any other file.
- **What it stores there:** backups of that installation's own data.
- **Who else gets the data:** nobody. It goes from the installation to that
  Drive account.
- **How to stop it:** remove `tlda-archive` under
  [third-party access](https://myaccount.google.com/connections) in the Google
  account, and delete its files from Drive.

Questions can be opened as an issue on this repository.
