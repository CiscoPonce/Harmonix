# Harmonix for Wear OS

A small watch app for Wear OS 6. It signs in once, shows today’s word, and has two buttons: **Word** speaks only that word, **Song** plays the short preview.

This app is its own install. It is not inside the phone Play bundle.

## Install on the watch

Turn on Developer options and Wireless debugging on the watch, then from a computer on the same network:

```bash
adb pair <watch-ip>:<pair-port>
adb connect <watch-ip>:<debug-port>
adb -s <watch-ip>:<debug-port> install -r wear/app/build/outputs/apk/debug/app-debug.apk
```

Build the apk first:

```bash
cd wear && ./gradlew :app:assembleDebug
```
