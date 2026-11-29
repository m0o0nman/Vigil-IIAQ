#include "device.h"
#include "reply.h"
#include <ArduinoJson.h>
#include <DNSServer.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_system.h>
#include <time.h>

// Optional operator-supplied public HTTPS URL and trust root, never device secrets.
#if __has_include("site_config.h")
#include "site_config.h"
#else
static const char* INGEST_URL="";
static const char* ROOT_CA="";
#endif

struct Settings {char ssid[33], password[65], secret[129];};
static Settings settings{};
static bool savedAnchor=false;
static uint32_t modelSignature=0;
static float anchorR0=NAN,anchorX0=NAN,anchorT0=NAN,anchorH0=NAN;
static char bootId[33], setupNonce[33];
static WebServer portal(80);
static DNSServer dns;
static bool serving=false, credentialsChanged=false;
static const unsigned batchSize=20;
static Record batch[batchSize];

static bool transfer(char* dest,size_t capacity,const String& value) {
  if (value.length()>=capacity) return false;
  for(unsigned i=0;i<value.length();++i)
    if ((unsigned char)value[i]<32 || (unsigned char)value[i]==127) return false;
  memcpy(dest,value.c_str(),value.length()+1);
  return true;
}

static void portalForm() {
  if (portal.client().localIP()!=WiFi.softAPIP()) { portal.send(403,"text/plain","Forbidden"); return; }
  portal.sendHeader("Cache-Control","no-store");
  portal.send(200,"text/html",String("<form method='post' action='/save'>Wi-Fi SSID <input name='ssid' required>"
    " Wi-Fi password <input type='password' name='password'> Device secret <input type='password' name='secret' required>"
    "<input type=hidden name=nonce value=")+setupNonce+"><button>Save</button></form>");
}

static void configurePortal() {
  portal.on("/",HTTP_GET,portalForm);
  portal.onNotFound(portalForm);
  portal.on("/save",HTTP_POST,[](){
    if (portal.client().localIP()!=WiFi.softAPIP() || portal.arg("nonce")!=setupNonce) { portal.send(403,"text/plain","Forbidden"); return; }
    Settings next{};
    if (!transfer(next.ssid,sizeof(next.ssid),portal.arg("ssid")) || !next.ssid[0] ||
        !transfer(next.password,sizeof(next.password),portal.arg("password")) ||
        !transfer(next.secret,sizeof(next.secret),portal.arg("secret")) || !next.secret[0]) {
      portal.send(400,"text/plain","Invalid settings"); return;
    }
    Preferences prefs;
    bool saved=prefs.begin("vigil-net",false) && prefs.putBytes("config",&next,sizeof(next))==sizeof(next);
    prefs.end();
    if (!saved) { portal.send(500,"text/plain","Save failed"); return; }
    settings=next;
    portal.send(200,"text/plain","Saved. Reconnecting.");
    credentialsChanged=true;
  });
}

static void randomHex(char* dest,size_t bytes) {
  uint8_t raw[16];
  esp_fill_random(raw,bytes);
  for(size_t i=0;i<bytes;++i) snprintf(dest+2*i,3,"%02x",raw[i]);
}

static void startPortal() {
  char password[25];
  randomHex(password,12); randomHex(setupNonce,16);
  WiFi.mode(WIFI_AP_STA);
  if (!WiFi.softAP("VIGIL-Setup",password)) return;
  Serial.printf("Temporary setup AP VIGIL-Setup password %s\n",password);
  dns.start(53,"*",WiFi.softAPIP());
  portal.begin();
  serving=true;
}

static void stopPortal() {
  if (!serving) return;
  dns.stop(); portal.stop(); WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
  serving=false;
}

static void number(JsonObject obj,const char* key,float value) {
  if (isfinite(value)) obj[key]=value;
  else obj[key]=nullptr;
}

static void encodeMQ(JsonObject mq,const MQReading& m,uint32_t reference) {
  mq["seq"]=m.seq; mq["at_ms"]=m.at; mq["valid"]=m.seq && m.valid;
  mq["fresh"]=m.seq && m.valid && reference-m.at<=1500;
  number(mq,"adc_raw",m.seq?m.raw:NAN); number(mq,"gpio_v",m.seq?m.pinV:NAN);
  number(mq,"ao_v",m.seq?m.aoV:NAN); number(mq,"rs_kohm",m.seq?m.rs:NAN);
}

static void encode(JsonObject o,const Record& r) {
  const auto& d=r.dust;
  const auto& m=r.mq;
  const auto& c=r.scd;
  o["seq"]=r.seq; o["uptime_ms"]=r.at;
  JsonObject dust=o["sharp"].to<JsonObject>();
  dust["seq"]=d.seq; dust["at_ms"]=d.at; dust["valid"]=d.valid;
  number(dust,"on_mv",d.on); number(dust,"off_mv",d.off); number(dust,"delta_mv",d.delta);
  dust["fresh"]=d.valid && r.at-d.at<=2500;
  dust["max_pulse_us"]=d.maxPulse; dust["min_pulse_us"]=d.minPulse;
  dust["rejected"]=d.rejected; dust["missed"]=d.missed;
  encodeMQ(o["mq135"].to<JsonObject>(),m,r.at);
  encodeMQ(o["mq_at_scd"].to<JsonObject>(),r.mqAtScd,c.at);
  JsonObject scd=o["scd40"].to<JsonObject>();
  scd["at_ms"]=c.at; scd["valid"]=c.valid && r.at-c.at<=30000; scd["control_fresh"]=c.valid && r.at-c.at<=15000;
  scd["error"]=c.error;
  number(scd,"co2_ppm",c.valid?c.ppm:NAN); number(scd,"temperature_c",c.valid?c.t:NAN);
  number(scd,"rh_pct",c.valid?c.h:NAN);
  o["fan_on"]=r.fan.on; o["fan_reason"]=r.fan.reason;
  o["local_override"]=strcmp(r.fan.reason,"backend") && strcmp(r.fan.reason,"no_command");
}

static WiFiClientSecure tls;
static HTTPClient http;

static void closeTransport() {
  http.setReuse(false);
  tls.stop();
  http.end();
}

static uint32_t usbHeartbeatAt = 0;
static bool usbHeartbeatSeen = false;

static void markUsbReady() {
  usbHeartbeatAt = millis();
  usbHeartbeatSeen = true;
}

static bool usbBridgeReady() {
  return usbHeartbeatSeen &&
         millis()-usbHeartbeatAt < 20000UL;
}

static bool pollSerialControl() {
  static char line[32];
  static size_t used = 0;
  static bool overflow = false;

  bool provision = false;
  unsigned budget = 1024;

  while (budget-- && Serial.available()) {
    int c = Serial.read();

    if (c < 0) break;
    if (c == '\r') continue;

    // Preserve the manual provisioning command.
    if (used == 0 && !overflow && c == 'P') {
      provision = true;
      continue;
    }

    if (c == '\n') {
      line[used] = '\0';

      if (!overflow &&
          !strcmp(line,"@VIGIL-USB-READY")) {
        markUsbReady();
      }

      used = 0;
      overflow = false;
      continue;
    }

    if (used < sizeof(line)-1)
      line[used++] = (char)c;
    else
      overflow = true;
  }

  return provision;
}

static void applyFanLease(
    const char* transport,
    bool eligible,
    const Record& record,
    const Lease& next,
    bool usable
) {
  const uint32_t now = millis();

  const bool recordFresh =
    now-record.at <= 15000UL;

  const bool co2Fresh =
    record.scd.valid &&
    now-record.scd.at <= 15000UL;

  const bool bounded =
    next.duration > 0 &&
    next.duration <= 10000UL;

  const bool applied =
    eligible &&
    recordFresh &&
    co2Fresh &&
    usable &&
    bounded &&
    next.on &&
    next.active(now);

  setLease(applied ? next : Lease{});

  const uint32_t remaining =
    applied ? next.duration-(now-next.start) : 0;

  Serial.printf(
    "[VIGIL-FAN-LEASE] Transport=%s Seq=%llu Eligible=%d CO2Fresh=%d Usable=%d AppliedOn=%d RemainingMs=%u\n",
    transport,
    (unsigned long long)record.seq,
    (int)eligible,
    (int)co2Fresh,
    (int)usable,
    (int)applied,
    (unsigned)remaining
  );
}

static bool usbUpload(
    const String& body,
    unsigned count,
    bool eligible
) {

  if (!count || body.length() > 32768)
    return false;

  String frame;

  if (!frame.reserve(body.length()+14))
    return false;

  frame = "\n@VIGIL-DATA ";
  frame += body;
  frame += '\n';

  if (frame.length() != body.length()+14)
    return false;

  const uint64_t expected = batch[count-1].seq;
  const uint32_t sent = millis();

  Serial.printf(
    "[VIGIL-USB] Sending %u records\n",
    count
  );

  size_t written = Serial.write(
    (const uint8_t*)frame.c_str(),
    frame.length()
  );

  if (written != frame.length())
    return false;

  const char prefix[] = "@VIGIL-ACK ";
  constexpr size_t prefixLength = sizeof(prefix)-1;

  char line[524];
  size_t used = 0;
  bool overflow = false;

  const uint32_t waiting = millis();

  while (millis()-waiting < 10000UL) {

    while (Serial.available() &&
           millis()-waiting < 10000UL) {

      int c = Serial.read();

      if (c < 0)
        break;

      if (c == '\r')
        continue;

      if (c != '\n') {
        if (used < sizeof(line)-1)
          line[used++] = (char)c;
        else
          overflow = true;

        continue;
      }

      line[used] = '\0';

      if (!overflow &&
          !strcmp(line,"@VIGIL-USB-READY")) {
        markUsbReady();
      }

      if (!overflow &&
          used > prefixLength &&
          !strncmp(line,prefix,prefixLength)) {

        Lease next{};
        bool usable = false;

        if (parseReply(
              line+prefixLength,
              used-prefixLength,
              bootId,
              expected,
              sent,
              next,
              usable
            )) {

          portENTER_CRITICAL(&dataMux);

          backlog.ack(expected);
          unsigned remaining = backlog.size;

          portEXIT_CRITICAL(&dataMux);

          Serial.printf(
            "[VIGIL-USB-ACK] Accepted=%llu Remaining=%u TotalMs=%u\n",
            (unsigned long long)expected,
            remaining,
            millis()-sent
          );

          applyFanLease(
            "USB",
            eligible,
            batch[count-1],
            next,
            usable
          );

          return true;
        }

        Serial.println(
          "[VIGIL-USB] Invalid or stale ACK ignored"
        );
      }

      used = 0;
      overflow = false;
    }

    delay(10);
  }

  Serial.println(
    "[VIGIL-USB] ACK timeout; records retained"
  );

  return false;
}

static bool upload(bool viaUsb=false) {
  portENTER_CRITICAL(&dataMux);
  unsigned count=backlog.copy(batch,batchSize);
  bool tailAtCopy=count==backlog.size;
  uint32_t drops=backlog.dropped;
  portEXIT_CRITICAL(&dataMux);
  if (!count) { Serial.println("[VIGIL-DIAG] Queue empty"); return true; }
  if (!viaUsb && (strncmp(INGEST_URL,"https://",8) || !ROOT_CA[0] || !settings.secret[0])) { Serial.println("[VIGIL-DIAG] Missing network configuration"); return false; }

  JsonDocument payload;
  bool eligible=tailAtCopy && millis()-batch[count-1].at<=5000;
  Serial.printf("[VIGIL-QUEUE] First=%llu Last=%llu Eligible=%d Age=%u Drops=%u\n", (unsigned long long)batch[0].seq, (unsigned long long)batch[count-1].seq, eligible, millis()-batch[count-1].at, drops); payload["command_eligible"]=eligible;
  payload["boot_id"]=bootId; payload["dropped_total"]=drops;
  if (savedAnchor) {
    JsonObject a=payload["legacy_mq_reference"].to<JsonObject>();
    a["model_sig"]=modelSignature;
    number(a,"r0",anchorR0); number(a,"x0",anchorX0);
    number(a,"t0",anchorT0); number(a,"h0",anchorH0);
  } else payload["legacy_mq_reference"]=nullptr;
  JsonArray records=payload["records"].to<JsonArray>();
  for(unsigned i=0;i<count;++i) encode(records.add<JsonObject>(),batch[i]);
  String body;
  if (payload.overflowed() || !serializeJson(payload,body) || body.length()!=measureJson(payload)) return false;

  if (viaUsb) return usbUpload(body,count,eligible);
  Serial.printf("[VIGIL-DIAG] Uploading %u records\n", count); bool alreadyConnected = tls.connected();
  if (!alreadyConnected) tls.setCACert(ROOT_CA);

  http.useHTTP10(false);
  http.setReuse(true);
  http.setConnectTimeout(5000);
  http.setTimeout(25000);

  Serial.printf(
    "[VIGIL-CONNECTION] ExistingTLS=%d RSSI=%d dBm\n",
    alreadyConnected,
    WiFi.RSSI()
  );
  if (!http.begin(tls,INGEST_URL)) { Serial.println("[VIGIL-DIAG] HTTPS begin failed"); return false; }
  http.addHeader("Content-Type","application/json");
  http.addHeader("X-Device-Secret",settings.secret);
  uint32_t sent=millis();
  int status=http.POST(body); Serial.printf("[VIGIL-DIAG] HTTP status=%d\n", status); if(status<0) Serial.println(http.errorToString(status));
  if (status!=200) {
    if (status<0) {
        char error[256] = {};
        int tlsError = tls.lastError(error, sizeof(error));
        Serial.printf("[VIGIL-TLS] Error=%d Message=%s\n", tlsError, error);

        Serial.printf(
          "[VIGIL-NET-ERROR] WiFi=%d RSSI=%d Heap=%u\n",
          (int)WiFi.status(),
          WiFi.RSSI(),
          (unsigned)ESP.getFreeHeap()
        );
    }
    return false;
}
  int length=http.getSize(); Serial.printf("[VIGIL-ACK] ResponseLength=%d UploadTime=%u ms\n", length, millis()-sent);
  if (length<=0 || length>512) { Serial.println("[VIGIL-ACK] Invalid response length"); return false; }
  char response[513];
  size_t got=http.getStream().readBytes(response,length); if (got!=(size_t)length) { Serial.printf("[VIGIL-ACK] Incomplete response: %u bytes\n",(unsigned)got); return false; }
  response[length]=0;
  Lease next{};
  bool usable=false;
  uint64_t ack=batch[count-1].seq;
  if (!parseReply(response,length,bootId,ack,sent,next,usable)) { Serial.println("[VIGIL-ACK] Reply validation FAILED"); return false; }
  http.end();

  Serial.printf(
    "[VIGIL-CONNECTION] KeptOpen=%d TotalMs=%u\n",
    tls.connected(),
    millis()-sent
  );

  portENTER_CRITICAL(&dataMux);
  // A replay response may acknowledge storage but must never actuate the fan.
  backlog.ack(ack); unsigned remaining=backlog.size;
  portEXIT_CRITICAL(&dataMux);
  Serial.printf(
    "[VIGIL-ACK] Accepted=%llu Remaining=%u\n",
    (unsigned long long)ack,
    remaining
  );

  applyFanLease(
    "HTTPS",
    eligible,
    batch[count-1],
    next,
    usable
  );
  return true;
}

void networkWorker(void*) {
  WiFi.persistent(false); WiFi.mode(WIFI_STA);
  randomHex(bootId,16);
  Preferences prefs;
  // Read only: legacy NVS keys in inputs/code/VIGIL_Phase3_Fixed.ino:101-109.
  if (prefs.begin("vigil_ml",true)) {
    savedAnchor=prefs.getBool("valid",false);
    modelSignature=prefs.getUInt("model_sig",0);
    anchorR0=prefs.getFloat("r0",NAN); anchorX0=prefs.getFloat("x0",NAN);
    anchorT0=prefs.getFloat("t0",NAN); anchorH0=prefs.getFloat("h0",NAN);
    prefs.end();
  }
  if (prefs.begin("vigil-net",true)) {
    if (prefs.getBytesLength("config")==sizeof(settings)) prefs.getBytes("config",&settings,sizeof(settings));
    prefs.end();
  }
  settings.ssid[sizeof(settings.ssid)-1]=settings.password[sizeof(settings.password)-1]=settings.secret[sizeof(settings.secret)-1]=0;
  configurePortal();
  uint32_t attempt=millis(),lastUpload=attempt;
  if (settings.ssid[0]) WiFi.begin(settings.ssid,settings.password);
  bool wasOnline=false; uint32_t lastDiag=0;

  bool usbMode = false;
  uint32_t lastHttpsProbe = millis()-30000UL;
  for (;;) {
    uint32_t now=millis();
    if (now-lastDiag>=5000) { lastDiag=now; Serial.printf("[VIGIL-DIAG] WiFi=%d IP=%s UTC=%lld Heap=%u\n", (int)WiFi.status(), WiFi.localIP().toString().c_str(), (long long)time(nullptr), (unsigned)ESP.getFreeHeap()); } if (pollSerialControl()) {
      Serial.println("[VIGIL] Manual provisioning requested");

      settings.ssid[0] = '\0';

      closeTransport();
      WiFi.disconnect(false, false);

      wasOnline = false;
      setLease({});
      startPortal();
      continue;
    }

    if (credentialsChanged) {
      closeTransport(); stopPortal(); WiFi.disconnect(); WiFi.begin(settings.ssid,settings.password);
      attempt=now; credentialsChanged=false; wasOnline=false;
    }
    if (WiFi.status()==WL_CONNECTED) {
      stopPortal();
      if (!wasOnline) {
        configTime(0,0,"pool.ntp.org","time.google.com");
        lastHttpsProbe = millis()-30000UL;
      }
      wasOnline=true;

    } else {
      if (wasOnline) { closeTransport(); attempt=now; wasOnline=false; setLease({}); }
      if (!serving && (!settings.ssid[0] || now-attempt>=30000)) startPortal();
      if (settings.ssid[0] && now-attempt>=30000) { WiFi.reconnect(); attempt=now; }
      if (serving) { dns.processNextRequest(); portal.handleClient(); }
    }
    now = millis();

    if (now-lastUpload >= 5000UL) {

      uint32_t uploadStarted = millis();

      bool wifiReady =
        WiFi.status()==WL_CONNECTED &&
        time(nullptr)>0;

      bool bridgeReady = usbBridgeReady();

      bool ok = false;

      bool tryHttps = wifiReady &&
        (!usbMode ||
         !bridgeReady ||
         now-lastHttpsProbe>=30000UL);

      if (tryHttps) {

        lastHttpsProbe = millis();

        ok = upload(false);

        if (ok) {
          if (usbMode) {
            Serial.println(
              "[VIGIL-TRANSPORT] USB -> HTTPS"
            );
          }

          usbMode = false;
        } else {
          closeTransport();
          setLease({});
        }
      }

      // Use USB when HTTPS is unavailable or failed.
      if (!ok && usbBridgeReady()) {

        if (!usbMode) {
          Serial.println(
            "[VIGIL-TRANSPORT] HTTPS -> USB"
          );
        }

        usbMode = true;
        ok = upload(true);
      }

      if (!ok) {
        setLease({});
      }

      portENTER_CRITICAL(&dataMux);
      bool behind = backlog.size>=5;
      portEXIT_CRITICAL(&dataMux);

      lastUpload = ok
        ? (behind ? millis()-5000UL : uploadStarted)
        : millis();
    }

    delay(10);
  }
}
