# SwitchBot

Adds support for SwitchBot BLE devices and connections via the hub.

# BLE Mode
Homey's BLE has issues caused by the way it implements.
The other possible issue with BLE is the range, and Homey may not be able to reach the devices.

The BLE Settings account login shows a waiting message until the OAuth callback completes, then reports success or the failure reason. The token is saved persistently in Homey, and reopening BLE Settings displays the saved authorization status without requiring another login. This is a separate authorization for encrypted Curtain 4 commands, not HUB account authorization. Login completion and failures are also recorded in the diagnostic log; successful login does not itself verify communication-key retrieval or device control.

To check Curtain 4 command encryption, select Homey BLE only and Basic Information (level 2), then send a motion command from Homey. The log identifies the encryption mode and reports when the two-byte GCM response tag has been verified. A missing or mismatched tag fails the command response check. Advertisement logs alone do not prove command encryption. The truncated tag provides only 16 bits of authentication, not a full 128-bit GCM tag; the clear response status is not independently authenticated by this check. Legacy CTR sessions have no response authentication tag.

# ESP32 BLE Hubs
Select ESP32 in the app settings to see discovered ESP32 hubs, their last announcements, statistics, and the devices and data reported by each hub. Select a hub's IP address to open its web page. The page refreshes every 30 seconds while open, and can also be refreshed manually. Older hub firmware may not provide the statistics endpoint.

In Log Settings, the source selector includes Homey BLE only and ESP32 BLE only. The existing BLE source still includes both transports. ESP32 device-callback logs follow the ESP32 filter even when device handlers run asynchronously. Error-level messages and login outcomes remain visible regardless of the selected source or device filter.

# Hub Mode
HUB devices use the cloud SwitchBot account login (or the legacy API token and secret in Old Settings). The separate BLE account login is only for encrypted BLE commands and is not required to list or control HUB devices. Failed HUB device requests display the API error in the Devices page. A saved OAuth session does not guarantee that SwitchBot will accept it; account errors such as code 190 with an empty `userID` require checking the HUB account authorization, not the BLE login.

To reauthorize, select HUB (CLOUD), open Devices and use Reauthorize HUB Account with the same SwitchBot account as your paired HUB devices. The login updates the selected existing HUB session instead of adding an unused session; it does not remove device pairings or change the separate BLE token. After completing login, return to Homey and select Get HUB Devices. If code 190 persists, SwitchBot may need to investigate the account-to-token mapping. Old Settings with a valid API token and secret is an alternative cloud authentication method.

The SwitchBot API has a limit of 10000 accesses per day per user, which is around once every 8.7 seconds. Therefore to work out the lowest polling interval you need to multiply that by the number of devices, as getting the position of each device requires one access. The app calculates the rate based on the number of device that need to be polled to ensure the limit is not exceeded.
The limit means the app could be slow to respond to some external changes, but most devices now support a webhook mechanism to receive updates, which is much faster and doesn't use the API allowance.

# Video Doorbell
Human detection has its own alarm and Flow trigger, separate from motion detection. Each human-detection event triggers the Flow card; the alarm resets after the configured motion / doorbell duration. Motion events and doorbell presses continue to use their existing alarms.

# Cameras
Event snapshots that are not yet available are retried over roughly a minute without delaying motion alarms. Signed camera image URLs are redacted from diagnostic logs.

Pan/Tilt Cam Plus 3K and Outdoor Pan/Tilt Cam 3K support motion events and the latest API snapshot. If an outdoor camera has no device type in the device list, pairing checks the status of untyped devices; this uses additional API requests. Such a camera may still appear unsupported in the settings support matrix, which uses the device list alone.

Solar Pan/Tilt Cam 2K supports battery and online status, snapshots, motion events and enabling or disabling detection. The API does not provide the current detection-enabled state, so the app does not change it during pairing and the toggle may not reflect changes made elsewhere. Vision Doorbell supports battery and online status only: SwitchBot does not currently document webhook events or control commands for it.

# Hub device status
Lock and Hub 3 motion states accept both older and current SwitchBot API formats. Relay 2PM overload alarms accept both numeric and Boolean values; Smart Lock door state and Motion Sensor brightness also update from webhooks.

# Feature Requests
This app is limited to the features provided by the SwitchBot API. You can find more details and request further features via their repository:
https://github.com/OpenWonderLabs/SwitchBotAPI
