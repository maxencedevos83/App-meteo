#!/usr/bin/env bash
# Essai sur émulateur : installe l'APK, ouvre l'appli, lance la vérification des alertes, puis affiche les plantages.
set -u
APK=${1:-meteo-widget.apk}
PKG=fr.maxence.meteo
adb install -r "$APK"
adb shell pm grant $PKG android.permission.POST_NOTIFICATIONS || true
# Position fictive à Paris : le widget doit calculer la prévision de la ville sur le téléphone.
adb shell pm grant $PKG android.permission.ACCESS_COARSE_LOCATION || true
adb shell pm grant $PKG android.permission.ACCESS_FINE_LOCATION || true
adb shell pm grant $PKG android.permission.ACCESS_BACKGROUND_LOCATION || true
adb shell cmd location set-location-enabled true || true
adb emu geo fix 2.3522 48.8566 || true
adb logcat -c
adb shell am start -W -n $PKG/.MainActivity
sleep 15
adb shell am start -W -n $PKG/.MainActivity
adb emu geo fix 2.3522 48.8566 || true
adb shell cmd jobscheduler run -f $PKG 4242 || true
sleep 20
# L'appli complète (interface embarquée dans l'APK) : la prévision doit s'afficher.
adb shell am start -W -n $PKG/.AppActivity
for i in $(seq 1 30); do adb logcat -d -s Meteo:I | grep -q "Appli affichée" && break; sleep 2; done
sleep 3
adb exec-out screencap -p > app.png || true
# Aperçus du widget à plusieurs tailles (gardés dans l'artefact « emulateur »).
adb shell am start -S -W -n $PKG/.MainActivity --ez apercus true
for i in $(seq 1 20); do adb logcat -d -s Meteo:I | grep -q "Aperçus du widget prêts" && break; sleep 2; done
adb pull /sdcard/Android/data/$PKG/files/apercus apercus || true
adb logcat -d -s Meteo:I | grep "Aperçu " || true
# Planche des aperçus en base64, lisible depuis le journal de la CI.
if [ -f apercus/planche.jpg ]; then echo "===== PLANCHE BASE64 ====="; base64 -w0 apercus/planche.jpg; echo; echo "===== FIN PLANCHE ====="; fi
adb shell input keyevent KEYCODE_HOME
sleep 3
echo "===== Plantages ====="
adb logcat -d -b crash | tee crash.txt
echo "===== Journal de l'appli ====="
adb logcat -d | grep -E "AndroidRuntime|$PKG|MeteoWidget|AlertJob| Meteo" | tail -150
adb shell dumpsys activity processes | grep -c "$PKG" || true
adb exec-out screencap -p > screen.png || true
echo "===== Position ====="
adb logcat -d -s Meteo:I | tee position.txt
echo "===== Erreurs de l'appli ====="
adb logcat -d -s Meteo:E | tee errors.txt
if [ -s crash.txt ]; then echo "PLANTAGE DÉTECTÉ"; exit 1; fi
# Prévision locale réussie : la ligne « Prévision locale : Paris 4.3° Couvert » avec une vraie température.
# (Un simple grep « Prévision locale » attrapait aussi « Prévision locale impossible » et laissait passer l'échec.)
if ! grep -qE "Prévision locale : Paris[^:]* -?[0-9]+(\.[0-9]+)?° " position.txt; then
  echo "PRÉVISION LOCALE ABSENTE"
  grep "Prévision locale" position.txt | tail -5
  # Même requête depuis la machine de la CI : distingue un souci d'émulateur d'un refus d'Open-Meteo.
  models=$(grep -o '"[a-z0-9_]*" to [0-9.]*' android/app/src/main/java/fr/maxence/meteo/LocalForecast.kt | cut -d'"' -f2 | paste -sd, -)
  vars=$(grep -o 'VARS = "[^"]*"' android/app/src/main/java/fr/maxence/meteo/LocalForecast.kt | cut -d'"' -f2)
  url="https://api.open-meteo.com/v1/forecast?latitude=48.8566&longitude=2.3522&hourly=$vars&models=$models&wind_speed_unit=kn&timezone=auto&forecast_days=8"
  echo "Depuis la CI : $url"
  body=$(curl -s -m 20 -w "\n%{http_code}" "$url")
  code=$(echo "$body" | tail -n1)
  echo "$body" | head -n -1 | tail -c 400; echo; echo "HTTP $code"
  for m in ${models//,/ }; do echo "$m : $(curl -s -o /dev/null -m 20 -w '%{http_code}' "${url/models=$models/models=$m}")"; done
  # Open-Meteo saturé ou en panne pour tout le monde (5xx, 429, injoignable) : l'appli n'y est pour rien,
  # on le signale sans bloquer la version. Sinon (requête refusée, ou la CI obtient la prévision et pas l'émulateur) : échec.
  if [ "$code" = 000 ] || [ "$code" = 429 ] || [ "$code" -ge 500 ]; then
    echo "::warning::Open-Meteo indisponible (HTTP $code) : prévision locale non vérifiée"
  else
    exit 1
  fi
fi
if grep -q " E Meteo" errors.txt; then echo "ERREUR DANS L'APPLI"; exit 1; fi
if ! grep -q "Appli affichée" position.txt; then echo "APPLI NON AFFICHÉE"; adb logcat -d -s Meteo:W | tail -40; exit 1; fi
echo "Aucun plantage."
