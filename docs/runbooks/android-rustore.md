# Android-сборка CityGo для RuStore

Профиль для Honor 200 собирает `arm64-v8a` с Android API 24+ (target 36).
Идентификатор приложения — `tech.citygo.platform`. Версию и возрастающий
`android.versionCode` задаёт [apps/mobile/app.json](../../apps/mobile/app.json).
Публичные адреса ведут в существующий pilot CityGo. Сборка и подписание выполняются отдельно.

## Сборка из зафиксированной ревизии

Понадобятся Linux x86-64, Node 24, pnpm 10.15.0, JDK 17 и Android SDK.
[Dockerfile](../../scripts/android-rustore.Dockerfile) фиксирует образы Node и JDK.
Для Windows используйте Docker Desktop Linux с диском данных на D: либо WSL с дистрибутивом
на D:. Храните там же исходники, кэши SDK, Gradle и pnpm, каталог вывода и временные файлы.

В Linux SDK с установленными command-line tools подготовьте компоненты Android:

```sh
sdkmanager --sdk_root="$ANDROID_HOME" 'platforms;android-36' 'build-tools;36.0.0' \
  'build-tools;35.0.0' 'ndk;27.1.12297006' 'cmake;3.22.1' 'platform-tools'
```

Соберите образ инструментов. Загрузки Android SDK, Gradle и зависимостей потребуются
при заполнении нового кэша. В следующем примере `ANDROID_HOME` указывает на Linux SDK,
`BUILD_ROOT` — на пустой абсолютный каталог, доступный на запись пользователю контейнера
(UID 1000). В WSL исходники, SDK и `BUILD_ROOT` размещайте на D: или в Linux-томе на D:.

```sh
docker build -t citygo-rustore-tools - < scripts/android-rustore.Dockerfile
mkdir -p "$BUILD_ROOT"/{source,out,gradle,pnpm}
git archive HEAD | tar -xf - -C "$BUILD_ROOT/source"
docker run --rm --entrypoint /bin/bash \
  --mount "type=bind,src=$BUILD_ROOT/source,dst=/work/repo" \
  --mount "type=bind,src=$BUILD_ROOT/out,dst=/out" \
  --mount "type=bind,src=$ANDROID_HOME,dst=/sdk,readonly" \
  --mount "type=bind,src=$BUILD_ROOT/gradle,dst=/cache/gradle" \
  --mount "type=bind,src=$BUILD_ROOT/pnpm,dst=/cache/pnpm" \
  -e ANDROID_HOME=/sdk -e GRADLE_USER_HOME=/cache/gradle \
  -e npm_config_store_dir=/cache/pnpm -w /work/repo citygo-rustore-tools \
  scripts/android-rustore-build.sh /out/CityGo-arm64-unsigned.apk
```

Сохраните SHA коммита, вывод проверок и SHA-256 полученного APK вместе.
Для повторной проверки используйте новый каталог исходников с тем же коммитом.
Исходный release-keystore нужен только на следующем шаге.

## Подпись обновления

На Windows используйте тот же профиль подписи, что и у установленного APK 0.2.4.
Нужны локальный Docker Desktop Linux, Linux Build Tools 35.0.0, образ JDK,
указанный в Dockerfile, и прежний подписанный APK. В каталоге подписи находятся
`keystore/citygo-native-release-v1.p12` и `password.dpapi`, созданный владельцем
профиля Windows. Сверьте SHA-256 неподписанной сборки с результатом предыдущего шага.

```powershell
pwsh -File scripts/sign-rustore-apk.ps1 `
  -UnsignedApk $unsignedApk -ExpectedUnsignedSha256 $verifiedHash `
  -BaselineApk $installed024Apk -SdkRoot $linuxAndroidSdk `
  -SigningDirectory $signerDirectory -OutputApk $newApk
```

Подписывающий контейнер работает без сети. Проверяются идентификатор пакета,
рост `versionCode`, ABI, выравнивание APK и подписи v2/v3 с отпечатком старого
сертификата. Для передачи на устройство используйте подписанный APK и его
файл `.sha256`.

## Проверка на Honor 200

1. В установленном нативном CityGo 0.2.4 откройте «Диалоги» в обычном тестовом
   аккаунте. Запомните один диалог и его последнее сообщение. Закройте приложение.
2. Откройте новый подписанный APK и выберите **Обновить**. Сохраните данные
   установленного приложения. Если Android предлагает отдельную установку или
   сообщает о конфликте подписи, прервите проверку, сохранив старое приложение.
3. Откройте CityGo с того же значка. При действующей сессии открывается прежний
   аккаунт. В «Диалогах» найдите тот же диалог и последнее сообщение, затем
   повторите проверку после закрытия и холодного запуска.
4. Наберите черновик. Поле видно над клавиатурой, отправка для этой проверки
   не требуется. Запишите версию Android, версию приложения и результат.
   Переписку и данные аккаунта в отчёт не включайте.

Истёкшая серверная сессия требует обычного входа. История диалогов загружается
из аккаунта CityGo. Допуск в RuStore и публикация следуют после приёмки сборки.
