"""Synthetic startup approvals and containers; Linux locks are real."""
import base64
import copy
from contextlib import contextmanager
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

import backup as b
import start as s
import target as t
import worker as w
import test_migrate as migration_fixture
import test_prepare as preparation_fixture
from test_prepare import IMAGES, ORIGIN
from test_target import encoded

WEB_NETWORK = "f" * 64


def synthetic_start_approval(directory, migration, secret, network=WEB_NETWORK, profile=s.PROFILE):
    now = int(time.time())
    value = {"version": s.PROFILE_VERSIONS[profile], "purpose": "citygo-release-start", "profile": profile,
             "migration_approval_sha256": t.sha256(migration.path.read_bytes()),
             "api_secret_sha256": t.sha256(secret.read_bytes()), "web_network_id": network,
             "approved_at": now - 1, "expires_at": now + 3600, "allow_start": True, "allow_traffic": False}
    path = directory / "start-approval.json"
    path.write_bytes(encoded(value)); path.chmod(0o600)
    return s.Approval(path)


def detail(value, role, image, secret, profile=s.PROFILE):
    spec = s.compose_spec("citygo-fixture", ORIGIN, {role: image, ("web" if role == "api" else "api"): image}, secret, profile)
    service = spec["services"][role]
    return {**copy.deepcopy(value), "Config": {"Image": image["local_id"], "User": "1000:1000",
                "WorkingDir": "/app", "Entrypoint": service["entrypoint"], "Cmd": [role],
                "Labels": value["Labels"], "StopTimeout": 330 if role == "api" else 30,
                "Env": ["NODE_ENV=production", *[k + "=" + v for k, v in service["environment"].items()]]},
            "HostConfig": {"Init": True, "ReadonlyRootfs": True, "Privileged": False, "AutoRemove": False,
                "Memory": s.MEMORY, "MemorySwap": s.MEMORY, "PidsLimit": 128, "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges:true"], "RestartPolicy": {"Name": "no"},
                "PortBindings": {} if role == "api" else {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3000"}]}},
            "Mounts": ([{"Type": "bind", "Source": str(secret), "Destination": "/run/secrets/api.json", "RW": False}]
                       if role == "api" else []),
            "NetworkSettings": {"Networks": {**{"citygo-fixture_web_api": {"NetworkID": WEB_NETWORK,
                "IPAddress": "172.30.92.11" if role == "api" else "172.30.92.10"}},
                **({"citygo-fixture_database": {"NetworkID": "e" * 64}} if role == "api" else {})}}}


class Validation(unittest.TestCase):
    def test_start_approval_has_exact_scope_profile_time_and_binding_types(self):
        now = 2000000000
        value = {"version": 1, "purpose": "citygo-release-start", "profile": s.PROFILE,
                 "migration_approval_sha256": "a" * 64, "api_secret_sha256": "b" * 64,
                 "web_network_id": WEB_NETWORK, "approved_at": now - 1, "expires_at": now + 100,
                 "allow_start": True, "allow_traffic": False}
        self.assertEqual(s.approval(encoded(value), now), value)
        routerai = {**value, "version": 2, "profile": s.ROUTERAI_PROFILE}
        self.assertEqual(s.approval(encoded(routerai), now), routerai)
        for profile, version in s.PROFILE_VERSIONS.items():
            approved = {**value, "version": version, "profile": profile}
            self.assertEqual(s.approval(encoded(approved), now), approved)
            for wrong in set(s.PROFILE_VERSIONS.values()) - {version}:
                with self.subTest(profile=profile, wrong_version=wrong), self.assertRaises(b.BackupError):
                    s.approval(encoded({**approved, "version": wrong}), now)
        for change in ({"version": True}, {"allow_start": 1}, {"allow_traffic": True}, {"profile": "any"},
                       {"expires_at": now}, {"approved_at": now + 1}, {"expires_at": now + 86400},
                       {"migration_approval_sha256": "main"}, {"extra": "ignored"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): s.approval(encoded({**value, **change}), now)

    def test_fixed_profile_has_only_two_services_no_db_volume_hooks_build_or_public_ports(self):
        image = {"local_id": "sha256:" + "a" * 64}
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/private/api.json")
        self.assertEqual(set(spec["services"]), {"api", "web"})
        self.assertNotIn("volumes", spec)
        for service in spec["services"].values():
            self.assertEqual(service["image"], image["local_id"])
            self.assertEqual(service["restart"], "no")
            for key in ("build", "env_file", "post_start", "pre_stop", "privileged", "volumes"):
                self.assertNotIn(key, service)
        self.assertEqual(spec["services"]["web"]["ports"], ["127.0.0.1:3000:3000"])
        self.assertNotIn("ports", spec["services"]["api"])
        self.assertTrue(all(n["external"] for n in spec["networks"].values()))
        with self.assertRaises(b.BackupError): s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/$EVIL.json")

    def test_ready_and_headered_headerless_legacy_error_contract_are_strict(self):
        headers = {"content-type": "application/json", "x-citygo-contract-version": "1", "x-request-id": "test-id"}
        value = {"error": "Login required", "code": "UNAUTHENTICATED", "contractVersion": "1", "requestId": "test-id", "retryable": False}
        s.health(200, headers, b'{"status":"ok"}', ready=True)
        s.health(401, headers, encoded(value), ready=False)
        for status, changed_headers, body in ((200, headers, encoded(value)), (401, {}, encoded(value)),
                (401, headers, encoded({**value, "retryable": 0})), (401, headers, encoded({**value, "requestId": "other"})),
                (401, headers, b"<html>error</html>"), (401, headers, b"x" * 4097)):
            with self.assertRaises(b.BackupError): s.health(status, changed_headers, body, ready=False)

    def test_api_secret_rejects_provider_keys_admin_db_and_extra_configuration(self):
        value = b'{"DATABASE_URL":"postgresql://citygo_api:synthetic@postgres:5432/citygo_pilot"}'
        with patch.object(t, "read_file", return_value=value): self.assertEqual(s.api_secret("/unused"), value)
        for raw in (value.replace(b"citygo_api", b"postgres"), value.replace(b"@postgres", b"@other"),
                    value[:-1] + b',"OPENAI_API_KEY":"synthetic"}', value.replace(b"citygo_pilot", b"citygo_pilot?sslmode=disable")):
            with patch.object(t, "read_file", return_value=raw), self.assertRaises(b.BackupError): s.api_secret("/unused")

    def test_runtime_rejects_wrong_process_image_secret_port_network_and_permissions(self):
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]
        value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json")
        s.runtime(base, "api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        for key, val in (("Image", "sha256:" + "f" * 64), ("RestartCount", 1), ("State.Health.Status", "unhealthy"),
                        ("HostConfig.Privileged", True), ("HostConfig.Memory", 0), ("HostConfig.PortBindings", {"4000/tcp": []}),
                        ("Config.Cmd", ["worker"]), ("Config.User", "root"), ("Mounts", []), ("NetworkSettings.Networks", {})):
            bad = copy.deepcopy(base); parts = key.split("."); obj = bad
            for part in parts[:-1]: obj = obj[part]
            obj[parts[-1]] = val
            with self.subTest(key=key), self.assertRaises(b.BackupError):
                s.runtime(bad, "api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})

    def test_routerai_exact_secret_and_legacy_numeric_admin_ids(self):
        value = routerai_fixture()
        def validate(data, profile=s.ROUTERAI_PROFILE):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", profile)
        validate(value)
        validate({"DATABASE_URL": value["DATABASE_URL"], "ADMIN_USER_IDS": "1,2"}, s.PROFILE)
        with self.assertRaises(b.BackupError): validate(value, s.PROFILE)
        for key in value:
            bad = dict(value); del bad[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(bad)
        for change in ({"OPENAI_API_KEY": "synthetic-hidden"}, {"ROUTERAI_BASE_URL": "https://untrusted.test"},
                       {"AI_CREDIT_MODE": "disabled"}, {"ROUTERAI_UPSTREAM": "other"}, {"ROUTERAI_COUNTRY": "ru"},
                       {"ROUTERAI_MODEL": "other/model"}, {"ROUTERAI_REQUEST_TIMEOUT_MS": "240001"},
                       {"ROUTERAI_DATA_NOTICE": " "}, {"ROUTERAI_API_KEY": "line\nbreak"}, {"ADMIN_USER_IDS": "1,1"},
                       {"ADMIN_USER_IDS": "0001"}, {"ADMIN_USER_IDS": "a" * 36}, {"LLM_USER_DAILY_REQUEST_LIMIT": "10001"},
                       {"ROUTERAI_PRODUCTION_POLICY_ID": "true"}, {"ROUTERAI_REASONING_EFFORT": "low"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})

    def test_routerai_runtime_does_not_accept_disabled_profile_or_expose_key(self):
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", s.ROUTERAI_PROFILE)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, s.ROUTERAI_PROFILE)
        with self.assertRaises(b.BackupError): s.runtime(base, *args)
        for bad_env in ([e for e in base["Config"]["Env"] if not e.startswith("CITYGO_AI_PROFILE=")],
                        [*base["Config"]["Env"], "ROUTERAI_API_KEY=synthetic-hidden"]):
            bad = copy.deepcopy(base); bad["Config"]["Env"] = bad_env
            with self.assertRaises(b.BackupError): s.runtime(bad, *args, s.ROUTERAI_PROFILE)

    def test_citygo_10x_is_exact_and_cannot_enable_yookassa_or_reuse_legacy_approval(self):
        value = routerai_fixture(s.CITYGO_10X_PROFILE)
        def validate(data, profile=s.CITYGO_10X_PROFILE):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", profile)
        validate(value)
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for patch_value in ({"AI_CREDIT_MODE": "routerai_at_cost"}, {"AI_CREDIT_MODE": "disabled"},
                            {"YOOKASSA_MODE": "test"}, {"YOOKASSA_MODE": "live"},
                            {"YOOKASSA_SHOP_ID": "12345"}, {"YOOKASSA_SECRET_KEY": "test_hidden"},
                            {"OPENAI_API_KEY": "synthetic-hidden"}, {"ROUTERAI_MODEL": "other/model"}):
            with self.subTest(keys=list(patch_value)), self.assertRaises(b.BackupError): validate({**value, **patch_value})
        for profile in (s.PROFILE, s.ROUTERAI_PROFILE):
            with self.subTest(profile=profile), self.assertRaises(b.BackupError): validate(value, profile)
        with self.assertRaises(b.BackupError): validate(routerai_fixture())
        self.assertEqual(s.profile_environment(s.CITYGO_10X_PROFILE),
                         {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "routerai-citygo-10x-v1"})

    def test_citygo_10x_runtime_is_api_only_and_cannot_silently_downgrade(self):
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", s.CITYGO_10X_PROFILE)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, s.CITYGO_10X_PROFILE)
        for profile in (s.PROFILE, s.ROUTERAI_PROFILE):
            with self.assertRaises(b.BackupError): s.runtime(base, *args, profile)
        for extra in ("YOOKASSA_MODE=disabled", "YOOKASSA_SHOP_ID=12345", "YOOKASSA_SECRET_KEY=test_hidden"):
            bad = copy.deepcopy(base); bad["Config"]["Env"].append(extra)
            with self.assertRaises(b.BackupError): s.runtime(bad, *args, s.CITYGO_10X_PROFILE)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", s.CITYGO_10X_PROFILE)
        self.assertNotIn("CITYGO_AI_PROFILE", spec["services"]["web"]["environment"])

    def test_live_yookassa_is_a_separate_exact_profile_with_manual_npd(self):
        value = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_PROFILE)
        def validate(data, profile=s.CITYGO_10X_YOOKASSA_LIVE_PROFILE):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", profile)
        self.assertEqual(validate(value), encoded(value))
        self.assertEqual(s.PROFILE_VERSIONS[s.CITYGO_10X_YOOKASSA_LIVE_PROFILE], 4)
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"YOOKASSA_MODE": "test"}, {"YOOKASSA_MODE": "disabled"},
                       {"YOOKASSA_RECEIPT_MODE": "disabled"}, {"YOOKASSA_RECEIPT_MODE": "automatic"},
                       {"YOOKASSA_SHOP_ID": "0123"}, {"YOOKASSA_SHOP_ID": "0"}, {"YOOKASSA_SHOP_ID": "1" * 21},
                       {"YOOKASSA_SHOP_ID": 123}, {"YOOKASSA_SECRET_KEY": "test_synthetic-not-live"},
                       {"YOOKASSA_SECRET_KEY": "live_short"}, {"YOOKASSA_SECRET_KEY": "live_invalid/key"},
                       {"YOOKASSA_SECRET_KEY": "live_" + "x" * 8193}, {"YOOKASSA_SECRET_KEY": "live_line\nbreak"},
                       {"YOOKASSA_BASE_URL": "https://untrusted.test"}, {"WEB_ORIGIN": "https://untrusted.test"},
                       {"AI_CREDIT_MODE": "routerai_at_cost"}, {"ROUTERAI_MODEL": "other/model"},
                       {"ROUTERAI_UPSTREAM": "other"}, {"ROUTERAI_COUNTRY": "ru"},
                       {"OPENAI_API_KEY": "synthetic-hidden"}, {"LLM_USER_DAILY_ATTEMPT_LIMIT": "10001"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})
        for profile in (s.PROFILE, s.ROUTERAI_PROFILE, s.CITYGO_10X_PROFILE):
            with self.subTest(profile=profile), self.assertRaises(b.BackupError): validate(value, profile)
        for profile in (s.ROUTERAI_PROFILE, s.CITYGO_10X_PROFILE):
            with self.subTest(old_secret=profile), self.assertRaises(b.BackupError): validate(routerai_fixture(profile))
        # Zero attempt/request quotas are deliberately valid for closed preparation.
        validate({**value, **dict.fromkeys(s.ROUTERAI_LIMITS, "0")})

    def test_live_profile_exposes_only_a_marker_to_api_not_keys_or_web_or_worker(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_PROFILE
        self.assertEqual(s.profile_environment(profile),
                         {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "routerai-citygo-10x-yookassa-live-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for old in (s.PROFILE, s.ROUTERAI_PROFILE, s.CITYGO_10X_PROFILE):
            with self.subTest(profile=old), self.assertRaises(b.BackupError): s.runtime(base, *args, old)
        for extra in ("YOOKASSA_MODE=live", "YOOKASSA_SHOP_ID=12345", "YOOKASSA_SECRET_KEY=live_synthetic-not-live",
                      "YOOKASSA_RECEIPT_MODE=npd_manual", "ROUTERAI_API_KEY=synthetic-hidden"):
            bad = copy.deepcopy(base); bad["Config"]["Env"].append(extra)
            with self.subTest(extra=extra.split("=")[0]), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(set(spec["services"]), {"api", "web"})
        self.assertEqual(spec["services"]["api"]["environment"]["WEB_ORIGIN"], ORIGIN)
        self.assertEqual(spec["services"]["api"]["secrets"], [{"source": "api_config", "target": "api.json"}])
        self.assertNotIn("secrets", spec["services"]["web"])
        self.assertEqual(spec["services"]["web"]["ports"], ["127.0.0.1:3000:3000"])
        self.assertNotIn("ports", spec["services"]["api"])
        self.assertFalse(any("YOOKASSA" in key or key == "CITYGO_AI_PROFILE"
                             for key in spec["services"]["web"]["environment"]))

    def test_cn_live_v5_is_exact_pro_only_and_cannot_reinterpret_legacy_profiles(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_PROFILE
        value = routerai_fixture(profile)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        self.assertEqual(s.PROFILE_VERSIONS[profile], 5)
        self.assertEqual({k: value[k] for k in s.ROUTERAI_LIMITS}, dict.fromkeys(s.ROUTERAI_LIMITS, "0"))
        self.assertEqual(s.CLOSED_ONLY_PROFILES,
                         {s.CITYGO_10X_YOOKASSA_LIVE_PROFILE, profile, s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_SMS_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE,
                          s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE,
                          s.POSTPAY_ACTUAL_PROFILE, s.POSTPAY_CONTEXT64_PROFILE, s.POSTPAY_MEMORY_PROFILE,
                          s.POSTPAY_NATIVE_SEARCH_PROFILE, *s.MAX_BOT_PROFILES})
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"ROUTERAI_COUNTRY": "us"}, {"ROUTERAI_COUNTRY": "ru"},
                       {"ROUTERAI_MODEL": "deepseek/deepseek-v4-flash"}, {"ROUTERAI_UPSTREAM": "yandex"},
                       {"ROUTERAI_REASONING_EFFORT": "low"}, {"ROUTERAI_MAX_OUTPUT_TOKENS": "32768"},
                       {"ROUTERAI_MAX_OUTPUT_TOKENS": "4097"}, {"LLM_MAX_INPUT_BYTES": "64000"},
                       {"LLM_MAX_INPUT_BYTES": "8193"}, {"ROUTERAI_REQUEST_TIMEOUT_MS": "240001"},
                       {"YOOKASSA_MODE": "test"}, {"YOOKASSA_MODE": "disabled"},
                       {"YOOKASSA_RECEIPT_MODE": "automatic"}, {"YOOKASSA_SECRET_KEY": "test_synthetic"},
                       {"AI_CREDIT_MODE": "routerai_at_cost"}, {"OPENAI_API_KEY": "synthetic-hidden"},
                       {"ROUTERAI_BASE_URL": "https://untrusted.test"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in (s.PROFILE, s.ROUTERAI_PROFILE, s.CITYGO_10X_PROFILE, s.CITYGO_10X_YOOKASSA_LIVE_PROFILE):
            with self.subTest(old_profile=old), self.assertRaises(b.BackupError): validate(value, old)
            if old != s.PROFILE:
                legacy = routerai_fixture(old)
                with self.subTest(old_secret=old), self.assertRaises(b.BackupError): validate(legacy)
                self.assertEqual(legacy["ROUTERAI_COUNTRY"], "us")
                self.assertEqual(legacy["ROUTERAI_MAX_OUTPUT_TOKENS"], "32768")
                self.assertEqual(legacy["LLM_MAX_INPUT_BYTES"], "64000")

    def test_cn_live_runtime_marker_is_api_only_and_cannot_use_a_legacy_marker(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_PROFILE
        self.assertEqual(s.profile_environment(profile),
                         {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "routerai-citygo-10x-yookassa-live-cn-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for old in (s.PROFILE, s.ROUTERAI_PROFILE, s.CITYGO_10X_PROFILE, s.CITYGO_10X_YOOKASSA_LIVE_PROFILE):
            with self.subTest(old_profile=old), self.assertRaises(b.BackupError): s.runtime(base, *args, old)
        for extra in ("ROUTERAI_COUNTRY=cn", "ROUTERAI_API_KEY=synthetic-hidden",
                      "YOOKASSA_SECRET_KEY=live_synthetic-not-live"):
            bad = copy.deepcopy(base); bad["Config"]["Env"].append(extra)
            with self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertNotIn("CITYGO_AI_PROFILE", spec["services"]["web"]["environment"])
        self.assertNotIn("secrets", spec["services"]["web"])
        self.assertEqual(spec["services"]["api"]["restart"], "no")
        self.assertNotIn("ports", spec["services"]["api"])


    def test_cn_fiscal_v6_is_exact_closed_and_distinct_from_receipt_free_profiles(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_PROFILE
        value = routerai_fixture(profile)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        self.assertEqual(s.PROFILE_VERSIONS[profile], 6)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"YOOKASSA_FISCAL_PROFILE": "unknown"},
                       {"YOOKASSA_FISCAL_PROFILE": " citygo_service_full_payment_v1"},
                       {"YOOKASSA_TAX_SYSTEM_CODE": "1"}, {"ROUTERAI_COUNTRY": "us"},
                       {"YOOKASSA_MODE": "test"}, {"YOOKASSA_RECEIPT_MODE": "disabled"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in set(s.PROFILE_VERSIONS)-{profile}:
            with self.subTest(old_profile=old), self.assertRaises(b.BackupError): validate(value, old)
            if old != s.PROFILE:
                with self.subTest(old_secret=old), self.assertRaises(b.BackupError): validate(routerai_fixture(old))
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai",
                         "CITYGO_AI_PROFILE": "routerai-citygo-10x-yookassa-live-cn-fiscal-v2"})
        image = {"local_id": "sha256:"+"c"*64, "config_id": "sha256:"+"c"*64}
        spec=s.compose_spec("citygo-fixture", ORIGIN, {"api":image,"web":image}, "/tmp/api.json", profile)
        self.assertNotIn("CITYGO_AI_PROFILE", spec["services"]["web"]["environment"])
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_cn_fiscal_overdraft_v7_requires_explicit_exact_new_scope_and_keeps_legacy_immutable(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_PROFILE
        value = routerai_fixture(profile)
        legacy = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_PROFILE)
        self.assertEqual(value, {**legacy, "AI_CREDIT_RESERVATION_MODE": "fixed5_overdraft"})
        self.assertNotIn("AI_CREDIT_RESERVATION_MODE", legacy)
        self.assertEqual(s.PROFILE_VERSIONS[profile], 7)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"AI_CREDIT_RESERVATION_MODE": "full"}, {"AI_CREDIT_RESERVATION_MODE": "fixed5_overdraft "},
                       {"AI_CREDIT_RESERVATION_MODE": True}, {"AI_CREDIT_MODE": "routerai_at_cost"},
                       {"AI_CREDIT_UNREVIEWED_SETTING": "synthetic-hidden"},
                       {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"YOOKASSA_RECEIPT_MODE": "disabled"},
                       {"ROUTERAI_COUNTRY": "us"}, {"ROUTERAI_MAX_OUTPUT_TOKENS": "4097"},
                       {"LLM_MAX_INPUT_BYTES": "8193"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in set(s.PROFILE_VERSIONS)-{profile}:
            with self.subTest(old_profile=old), self.assertRaises(b.BackupError): validate(value, old)
            if old != s.PROFILE:
                with self.subTest(old_secret=old), self.assertRaises(b.BackupError): validate(routerai_fixture(old))
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai",
            "CITYGO_AI_PROFILE": "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for old in set(s.PROFILE_VERSIONS)-{profile}:
            with self.subTest(old_marker=old), self.assertRaises(b.BackupError): s.runtime(base, *args, old)
        for extra in ("AI_CREDIT_RESERVATION_MODE=fixed5_overdraft", "YOOKASSA_SECRET_KEY=live_synthetic-not-live"):
            bad = copy.deepcopy(base); bad["Config"]["Env"].append(extra)
            with self.subTest(extra=extra.split("=")[0]), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertNotIn("CITYGO_AI_PROFILE", spec["services"]["web"]["environment"])
        self.assertNotIn("AI_CREDIT_RESERVATION_MODE", spec["services"]["web"]["environment"])
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_email_v8_has_exact_independent_closed_scope_and_preserves_all_legacy_keys(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE
        value = routerai_fixture(profile)
        legacy = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_PROFILE)
        extra = {key: setting for key, setting in value.items() if key not in legacy}
        self.assertEqual(value, {**legacy, **extra})
        self.assertEqual(set(extra), {"EMAIL_REGISTRATION_MODE", "EMAIL_DELIVERY_PROVIDER", "POSTBOX_FROM_EMAIL",
            "PHONE_VERIFICATION_MODE", "SMS_RU_MODE"} | s.EMAIL_PRIVATE_KEYS | set(s.EMAIL_LIMITS))
        self.assertEqual(s.PROFILE_VERSIONS[profile], 8)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"EMAIL_REGISTRATION_MODE": "disabled"}, {"EMAIL_DELIVERY_PROVIDER": "disabled"},
                       {"POSTBOX_FROM_EMAIL": "other@xn--c1ajazlh.xn--p1ai"}, {"POSTBOX_FROM_EMAIL": "no-reply@ситиго.рф"},
                       {"POSTBOX_FROM_EMAIL": "no-reply@xn--c1ajazlh.xn--p1ai\r\nBcc:other@example.test"},
                       {"POSTBOX_ACCESS_KEY_ID": "short"}, {"POSTBOX_ACCESS_KEY_ID": "x" * 129},
                       {"POSTBOX_SECRET_ACCESS_KEY": "short"}, {"POSTBOX_SECRET_ACCESS_KEY": "x" * 257},
                       {"POSTBOX_SECRET_ACCESS_KEY": "secret with space"}, {"EMAIL_REGISTRATION_SECRET": "B" * 64},
                       {"EMAIL_REGISTRATION_SECRET": "b" * 63}, {"EMAIL_SEND_DAILY_LIMIT": "0"},
                       {"EMAIL_SEND_DAILY_LIMIT": "01"}, {"EMAIL_SEND_DAILY_LIMIT": "100001"},
                       {"EMAIL_SEND_TOTAL_LIMIT": "1000001"}, {"EMAIL_SEND_TOTAL_LIMIT": "1e3"}, {"EMAIL_SEND_TOTAL_LIMIT": 2},
                       {"PHONE_VERIFICATION_MODE": "sms_ru"}, {"SMS_RU_MODE": "test"},
                       {"SMS_RU_API_ID": "synthetic-must-not-be-present"}, {"PHONE_VERIFICATION_SECRET": "c" * 64},
                       {"AI_CREDIT_RESERVATION_MODE": "full"}, {"YOOKASSA_FISCAL_PROFILE": "disabled"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})
        validate({**value, "EMAIL_SEND_DAILY_LIMIT": "100000", "EMAIL_SEND_TOTAL_LIMIT": "1000000"})
        for old in set(s.PROFILE_VERSIONS) - {profile}:
            with self.subTest(old_profile=old), self.assertRaises(b.BackupError): validate(value, old)
            if old != s.PROFILE:
                with self.subTest(old_secret=old), self.assertRaises(b.BackupError): validate(routerai_fixture(old))
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        value = preparation_fixture.container("api"); value["Image"] = image["local_id"]; value["State"]["Dead"] = False
        base = detail(value, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for old in set(s.PROFILE_VERSIONS) - {profile}:
            with self.subTest(old_marker=old), self.assertRaises(b.BackupError): s.runtime(base, *args, old)
        for key in extra:
            bad = copy.deepcopy(base); bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertNotIn("secrets", spec["services"]["web"])
        self.assertFalse(any(key.startswith(("EMAIL_", "POSTBOX_", "PHONE_", "SMS_")) for service in spec["services"].values()
                             for key in service["environment"]))


    def test_email_v8_limits_accept_only_exact_unlimited_or_bounded_canonical_decimals(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE
        value = routerai_fixture(profile)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        for daily, total in (("unlimited", "unlimited"), ("unlimited", "1"), ("1", "unlimited"),
                             ("unlimited", "1000000"), ("100000", "unlimited"),
                             ("1", "1"), ("100000", "1000000")):
            data = {**value, "EMAIL_SEND_DAILY_LIMIT": daily, "EMAIL_SEND_TOTAL_LIMIT": total}
            with self.subTest(daily=daily, total=total):
                self.assertEqual(validate(data), encoded(data))
        for key, maximum in s.EMAIL_LIMITS.items():
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
            for invalid in ("", "UNLIMITED", "Unlimited", " unlimited", "unlimited ",
                            "unlimited\n", "unlimited\0", "unlimited\u200b", "unlіmited",
                            "Infinity", "NaN", "0", "-1", "+1", "01", "1.0", "1e3",
                            "0x10", "١", "１", str(maximum + 1),
                            0, 2, True, False, None, {}, [], ["unlimited"]):
                with self.subTest(key=key, invalid=invalid), self.assertRaises(b.BackupError):
                    validate({**value, key: invalid})
        for key in ("PHONE_SMS_GLOBAL_DAILY_LIMIT", "PHONE_SMS_GLOBAL_TOTAL_LIMIT",
                    "PHONE_VERIFICATION_MODE", "SMS_RU_MODE", *s.ROUTERAI_LIMITS):
            with self.subTest(non_email=key), self.assertRaises(b.BackupError):
                validate({**value, key: "unlimited"})
        for old in set(s.PROFILE_VERSIONS) - {profile, s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_SMS_PROFILE, *s.PROSTOSMS_PROFILES}:
            legacy = ({"DATABASE_URL": value["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old))
            with self.subTest(unchanged_legacy=old):
                self.assertEqual(validate(legacy, old), encoded(legacy))
            for key in s.EMAIL_LIMITS:
                with self.subTest(old=old, added_email=key), self.assertRaises(b.BackupError):
                    validate({**legacy, key: "unlimited"}, old)
            if old != s.PROFILE:
                for key in s.ROUTERAI_LIMITS:
                    with self.subTest(old=old, routing=key), self.assertRaises(b.BackupError):
                        validate({**legacy, key: "unlimited"}, old)

    def test_email_sms_v9_is_exact_closed_only_with_separate_phone_identity_and_numeric_caps(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_SMS_PROFILE
        value = routerai_fixture(profile)
        legacy = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE)
        extra = {k: v for k, v in value.items() if k not in legacy}
        self.assertEqual(set(extra), s.PHONE_SMS_PRIVATE_KEYS | set(s.PHONE_SMS_LIMITS))
        self.assertEqual(value, {**legacy, "PHONE_VERIFICATION_MODE": "sms_ru", "SMS_RU_MODE": "live", **extra})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 9);self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, chosen=profile):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", chosen)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value);del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"PHONE_VERIFICATION_MODE": "required"}, {"PHONE_VERIFICATION_MODE": "disabled"},
                       {"SMS_DELIVERY_PROVIDER": "sms_ru"}, {"SMS_RU_MODE": "test"}, {"SMS_RU_MODE": "disabled"},
                       {"PHONE_VERIFICATION_SECRET": value["EMAIL_REGISTRATION_SECRET"]},
                       {"PHONE_VERIFICATION_SECRET": "B" * 64}, {"PHONE_VERIFICATION_SECRET": "b" * 63},
                       {"SMS_RU_API_ID": "short"}, {"SMS_RU_API_ID": "x" * 129}, {"SMS_RU_API_ID": "key\nprivate"},
                       {"SMS_RU_FROM": ""}, {"SMS_RU_FROM": "ситиго.рф"}, {"SMS_RU_FROM": "CityGo "},
                       {"SMS_RU_FROM": "CityGo\r\nBcc:x"}, {"SMS_RU_FROM": "x" * 12},
                       {"AI_CREDIT_RESERVATION_MODE": "full"}, {"YOOKASSA_MODE": "test"}, {"YOOKASSA_FISCAL_PROFILE": "disabled"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for key, maximum in s.PHONE_SMS_LIMITS.items():
            for invalid in ("0", "01", "-1", "+1", "1.0", "1e3", "unlimited", "Infinity", "NaN", " 1", "1\n", str(maximum + 1), 1, True, None, {}, []):
                with self.subTest(key=key, invalid=invalid), self.assertRaises(b.BackupError): validate({**value, key: invalid})
            for good in ("1", str(maximum)):
                chosen = {**value, key: good};self.assertEqual(validate(chosen), encoded(chosen))
        for daily, total in (("unlimited", "unlimited"), ("unlimited", "1"), ("1", "unlimited")):
            chosen = {**value, "EMAIL_SEND_DAILY_LIMIT": daily, "EMAIL_SEND_TOTAL_LIMIT": total, "SMS_RU_FROM": "SMS.RU"}
            self.assertEqual(validate(chosen), encoded(chosen))
        for old in set(s.PROFILE_VERSIONS) - {profile, *s.PROSTOSMS_PROFILES}:
            with self.subTest(old_marker=old), self.assertRaises(b.BackupError): validate(value, old)
            old_value = {"DATABASE_URL": value["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(old_value, old), encoded(old_value))
            with self.subTest(old_payload=old), self.assertRaises(b.BackupError): validate(old_value)
            for key in extra:
                with self.subTest(old=old, added_phone_key=key), self.assertRaises(b.BackupError): validate({**old_value, key: extra[key]}, old)
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api");container["Image"] = image["local_id"];container["State"]["Dead"] = False
        base = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for key in extra:
            bad = copy.deepcopy(base);bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertFalse(any(k.startswith(("EMAIL_", "POSTBOX_", "PHONE_", "SMS_")) for service in spec["services"].values() for k in service["environment"]))
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_prostosms_v10_is_separate_closed_only_and_cannot_reinterpret_any_legacy_profile(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_PROFILE
        value = routerai_fixture(profile);legacy = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE)
        extra = {k: v for k, v in value.items() if k not in legacy}
        self.assertEqual(set(extra), {"PROSTOSMS_MODE"} | s.PROSTOSMS_PRIVATE_KEYS | set(s.PHONE_SMS_LIMITS))
        self.assertEqual(value, {**legacy, "PHONE_VERIFICATION_MODE": "prosto_sms", **extra});self.assertEqual(value["SMS_RU_MODE"], "disabled")
        self.assertEqual(s.PROFILE_VERSIONS[profile], 10);self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, chosen=profile):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", chosen)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value);del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"PHONE_VERIFICATION_MODE": "sms_ru"}, {"PHONE_VERIFICATION_MODE": "required"}, {"PROSTOSMS_MODE": "disabled"}, {"PROSTOSMS_MODE": "test"},
                      {"SMS_RU_MODE": "live"}, {"SMS_RU_MODE": "test"}, {"SMS_RU_API_ID": "synthetic-forbidden"}, {"SMS_RU_FROM": "CityGo"},
                      {"PROSTOSMS_API_KEY": "x" * 15}, {"PROSTOSMS_API_KEY": "x" * 257}, {"PROSTOSMS_API_KEY": "has an internal space"},
                      {"PROSTOSMS_API_KEY": "x" * 16 + "\n"}, {"PROSTOSMS_API_KEY": "é" * 16}, {"PROSTOSMS_API_KEY": "x" * 16 + "\x7f"},
                      {"PROSTOSMS_SENDER": ""}, {"PROSTOSMS_SENDER": "ситиго.рф"}, {"PROSTOSMS_SENDER": "x" * 12}, {"PROSTOSMS_SENDER": " CityGo"}, {"PROSTOSMS_SENDER": "-CityGo"}, {"PROSTOSMS_SENDER": "CityGo\r\n"},
                      {"PHONE_VERIFICATION_SECRET": value["EMAIL_REGISTRATION_SECRET"]}, {"PHONE_VERIFICATION_SECRET": "B" * 64}, {"PHONE_VERIFICATION_SECRET": "b" * 63},
                      {"AI_CREDIT_RESERVATION_MODE": "full"}, {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"PROSTOSMS_UNREVIEWED": "synthetic-forbidden"}, {"PROSTOSMS_ENDPOINT": "https://invalid.test"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for key, maximum in s.PHONE_SMS_LIMITS.items():
            for bad in ("0", "01", "-1", "+1", "1.0", "1e3", "unlimited", "Infinity", "NaN", str(maximum + 1), 1, True, None, {}, []):
                with self.subTest(key=key, bad=bad), self.assertRaises(b.BackupError): validate({**value, key: bad})
            for good in ("1", str(maximum)):
                data = {**value, key: good};self.assertEqual(validate(data), encoded(data))
        for key in ("!" * 16, "~" * 256):
            data = {**value, "PROSTOSMS_API_KEY": key, "PROSTOSMS_SENDER": "A1234567890", "EMAIL_SEND_DAILY_LIMIT": "unlimited", "EMAIL_SEND_TOTAL_LIMIT": "unlimited"}
            self.assertEqual(validate(data), encoded(data))
        for old in set(s.PROFILE_VERSIONS) - s.PROSTOSMS_PROFILES:
            old_value = {"DATABASE_URL": value["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(old_value, old), encoded(old_value))
            with self.subTest(old_marker=old), self.assertRaises(b.BackupError): validate(value, old)
            with self.subTest(old_payload=old), self.assertRaises(b.BackupError): validate(old_value)
            for key in ("PROSTOSMS_MODE", "PROSTOSMS_API_KEY", "PROSTOSMS_SENDER"):
                with self.subTest(old=old, added_prosto_key=key), self.assertRaises(b.BackupError): validate({**old_value, key: value[key]}, old)
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api");container["Image"] = image["local_id"];container["State"]["Dead"] = False
        base = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(base, *args, profile)
        for key in extra:
            bad = copy.deepcopy(base);bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertFalse(any(k.startswith(("EMAIL_", "POSTBOX_", "PHONE_", "SMS_", "PROSTOSMS_")) for service in spec["services"].values() for k in service["environment"]))
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_prostosms_v11_requires_two_exact_unlimited_sentinels_and_new_approval(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_PROFILE
        finite_profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_PROFILE
        value, finite = routerai_fixture(profile), routerai_fixture(finite_profile)
        self.assertEqual(value, {**finite, "PHONE_SMS_GLOBAL_DAILY_LIMIT": "unlimited", "PHONE_SMS_GLOBAL_TOTAL_LIMIT": "unlimited"})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 11);self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, chosen=profile):
            with patch.object(t, "read_file", return_value=encoded(data)): return s.api_secret("/unused", chosen)
        self.assertEqual(validate(value), encoded(value))
        for key in s.PHONE_SMS_LIMITS:
            for invalid in ("0", "1", "100000", "01", "-1", "UNLIMITED", " unlimited", "unlimited ", "unlimited\n", "unlimited\0", "unlimited\u200b", "unlіmited", "Infinity", "NaN", 0, 1, True, False, None, {}, [], ["unlimited"]):
                with self.subTest(key=key, invalid=invalid), self.assertRaises(b.BackupError): validate({**value, key: invalid})
        for key in value:
            missing = dict(value);del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for old in set(s.PROFILE_VERSIONS) - {profile}:
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
        with self.assertRaises(b.BackupError): validate(finite)
        for key in s.ROUTERAI_LIMITS:
            with self.subTest(ai_quota=key), self.assertRaises(b.BackupError): validate({**value, key: "unlimited"})
        for change in ({"SMS_RU_MODE": "live"}, {"PHONE_VERIFICATION_MODE": "sms_ru"}, {"PROSTOSMS_MODE": "disabled"},
                       {"PHONE_VERIFICATION_SECRET": value["EMAIL_REGISTRATION_SECRET"]}, {"YOOKASSA_FISCAL_PROFILE": "disabled"},
                       {"PROSTOSMS_ENDPOINT": "https://invalid.test"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api");container["Image"] = image["local_id"];container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, finite_profile)
        for key in s.PROSTOSMS_PRIVATE_KEYS | set(s.PHONE_SMS_LIMITS):
            bad = copy.deepcopy(current);bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)


    def test_assistant_modes_v12_requires_exact_separate_bundle_and_keeps_money_and_keys(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE
        prior = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_PROFILE
        value, legacy = routerai_fixture(profile), routerai_fixture(prior)
        extras = {"AI_ASSISTANT_MODES", "AI_MAXIMUM_REASONING_EFFORT", *s.ASSISTANT_MODES_KEYS}
        self.assertEqual({k: v for k, v in value.items() if k not in extras}, legacy)
        self.assertEqual(set(value) - set(legacy), extras)
        self.assertEqual(s.PROFILE_VERSIONS[profile], 12)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"AI_ASSISTANT_MODES": "disabled"}, {"AI_MAXIMUM_REASONING_EFFORT": "high"},
                       {"AI_MODES_PRODUCTION_POLICY_ID": "b" * 63}, {"AI_MODES_PRODUCTION_POLICY_ID": "B" * 64},
                       {"AI_MODES_DATA_NOTICE": ""}, {"AI_MODES_DATA_NOTICE": "notice\nextra"},
                       {"AI_MODES_DATA_NOTICE": "x" * 4001}, {"AI_MODES_DATA_NOTICE": "😀" * 2001},
                       {"GIGACHAT_CREDENTIALS": "synthetic-forbidden"}, {"OPENAI_API_KEY": "synthetic-forbidden"},
                       {"AI_MODES_ENDPOINT": "https://invalid.test"}, {"AI_CREDIT_RESERVATION_MODE": "full"},
                       {"PHONE_SMS_GLOBAL_DAILY_LIMIT": "1"}, {"YOOKASSA_FISCAL_PROFILE": "disabled"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in set(s.PROFILE_VERSIONS) - {profile}:
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
        with self.assertRaises(b.BackupError): validate(legacy)
        self.assertEqual(validate(legacy, prior), encoded(legacy))

    def test_assistant_modes_v12_runtime_is_api_only_and_mount_bound(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api");container["Image"] = image["local_id"];container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_PROFILE)
        for key in ("AI_ASSISTANT_MODES", "AI_MAXIMUM_REASONING_EFFORT", *s.ASSISTANT_MODES_KEYS):
            bad = copy.deepcopy(current);bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertFalse(any(k.startswith(("AI_MODES_", "AI_ASSISTANT_", "AI_MAXIMUM_", "GIGACHAT_")) for service in spec["services"].values() for k in service["environment"]))
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_gigachat_flat3_v13_has_separate_exact_closed_scope_and_retains_every_prior_transport(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE
        prior = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE
        value, legacy = routerai_fixture(profile), routerai_fixture(prior)
        additions = {"AI_MINIMUM_FIXED_FEE": "enabled", "GIGACHAT_MODEL": "GigaChat-3-Ultra",
                     "GIGACHAT_SCOPE": "GIGACHAT_API_PERS", "GIGACHAT_CA_BUNDLE_FILE": "/app/certs/russian-trusted-root.crt",
                     "LLM_REQUEST_TIMEOUT_MS": "60000"}
        # A new recipient/pricing bundle has its own notice and approval hash;
        # every existing finance, email, phone and RouterAI setting stays exact.
        self.assertEqual({k: v for k, v in value.items() if k not in {*additions, "GIGACHAT_CREDENTIALS", *s.ASSISTANT_MODES_KEYS}},
                         {k: v for k, v in legacy.items() if k not in s.ASSISTANT_MODES_KEYS})
        self.assertEqual(set(value) - set(legacy), {*additions, "GIGACHAT_CREDENTIALS"})
        self.assertEqual({k: value[k] for k in additions}, additions)
        self.assertEqual(s.PROFILE_VERSIONS[profile], 13)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        self.assertIn(profile, s.PROSTOSMS_UNLIMITED_PROFILES)
        def validate(data, chosen=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", chosen)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"AI_MINIMUM_FIXED_FEE": "disabled"}, {"AI_MINIMUM_FIXED_FEE": "3"},
                       {"GIGACHAT_MODEL": "GigaChat-3-Max"}, {"GIGACHAT_MODEL": "GigaChat-3-Ultra:latest"},
                       {"GIGACHAT_SCOPE": "GIGACHAT_API_B2B"}, {"GIGACHAT_SCOPE": "GIGACHAT_API_CORP"},
                       {"GIGACHAT_CA_BUNDLE_FILE": "/tmp/arbitrary.pem"}, {"GIGACHAT_CA_BUNDLE_FILE": "/app/certs/../untrusted.pem"},
                       {"LLM_REQUEST_TIMEOUT_MS": "60001"}, {"LLM_REQUEST_TIMEOUT_MS": "240000"},
                       {"GIGACHAT_BASE_URL": "https://untrusted.test"}, {"GIGACHAT_AUTH_URL": "https://untrusted.test"},
                       {"GIGACHAT_REJECT_UNAUTHORIZED": "false"}, {"NODE_TLS_REJECT_UNAUTHORIZED": "0"},
                       {"NODE_EXTRA_CA_CERTS": "/tmp/arbitrary.pem"}, {"SSL_CERT_FILE": "/tmp/arbitrary.pem"},
                       {"GIGACHAT_PRICE": "0"}, {"AI_MINIMUM_PRICE": "1"}, {"AI_MINIMUM_FEE_MICROS": "1"},
                       {"OPENAI_API_KEY": "synthetic-forbidden"}, {"AI_CREDIT_RESERVATION_MODE": "full"},
                       {"AI_CREDIT_MODE": "routerai_at_cost"}, {"YOOKASSA_MODE": "test"},
                       {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"PHONE_SMS_GLOBAL_DAILY_LIMIT": "100"},
                       {"PROSTOSMS_MODE": "disabled"}, {"EMAIL_REGISTRATION_MODE": "disabled"}):
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in set(s.PROFILE_VERSIONS) - {profile}:
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
            if s.PROFILE_VERSIONS[old] < 13:
                previous = ({"DATABASE_URL": legacy["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old))
                with self.subTest(extra_legacy_key=old), self.assertRaises(b.BackupError):
                    validate({**previous, "GIGACHAT_CREDENTIALS": value["GIGACHAT_CREDENTIALS"]}, old)
        self.assertEqual(validate(legacy, prior), encoded(legacy))
        with self.assertRaises(b.BackupError): validate(legacy)

    def test_gigachat_flat3_credentials_are_canonical_basic_and_share_application_account_contract(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE
        value = routerai_fixture(profile)
        def wire(raw): return base64.b64encode(raw).decode("ascii")
        def validate(credentials):
            with patch.object(t, "read_file", return_value=encoded({**value, "GIGACHAT_CREDENTIALS": credentials})):
                return s.api_secret("/unused", profile)
        valid = [wire(b"client:synthetic-secret"), wire(b"client:synthetic-secret").rstrip("="),
                 wire(b"a:b"), wire(b"A_0.-:secret:with:colons"), wire(b"a" * 200 + b":synthetic")]
        for credentials in valid:
            with self.subTest(valid_shape=len(credentials)): self.assertTrue(validate(credentials))
        invalid = ["", "synthetic-not-base64", "A", "====", "YQ==ZZ", "YTp=", "YTpz=", "a" * 4097,
                   wire(b"client"), wire(b":secret"), wire(b"client:"), wire(b"client with spaces:secret"),
                   wire(b".client:secret"), wire(b"a" * 201 + b":secret"), wire(b"client:secret\n"),
                   wire(b"client:secret\0"), wire(b"client:secret\x7f"), wire(b"client:secret\xff"),
                   1, True, None, {}, []]
        for credentials in invalid:
            with self.subTest(invalid_type=type(credentials).__name__), self.assertRaises(b.BackupError): validate(credentials)

    def test_gigachat_flat3_v13_runtime_keeps_one_private_api_mount_and_no_tls_or_price_environment(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE
        prior = s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE
        marker = "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1"
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": marker})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api"); container["Image"] = image["local_id"]; container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, prior)
        for key in ("AI_MINIMUM_FIXED_FEE", "GIGACHAT_CREDENTIALS", "GIGACHAT_MODEL", "GIGACHAT_SCOPE",
                    "GIGACHAT_CA_BUNDLE_FILE", "GIGACHAT_BASE_URL", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
                    "AI_MINIMUM_PRICE", "LLM_REQUEST_TIMEOUT_MS"):
            bad = copy.deepcopy(current); bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        bad = copy.deepcopy(current)
        bad["Mounts"].append({"Type": "bind", "Source": "/tmp/other.pem", "Destination": "/app/certs/russian-trusted-root.crt", "RW": False})
        with self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(spec["services"]["api"]["secrets"], [{"source": "api_config", "target": "api.json"}])
        self.assertEqual(spec["secrets"], {"api_config": {"file": "/tmp/api.json"}})
        self.assertNotIn("secrets", spec["services"]["web"])
        self.assertFalse(any(k.startswith(("GIGACHAT_", "AI_MINIMUM_", "NODE_TLS_", "NODE_EXTRA_CA_"))
                             for service in spec["services"].values() for k in service["environment"]))


    def test_postpay_v14_has_new_exact_closed_keyset_and_old_profiles_reject_it(self):
        profile = s.POSTPAY_ACTUAL_PROFILE
        legacy = routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE)
        value = routerai_fixture(profile)
        additions = {"AI_CUSTOMER_BILLING_MODE": "postpay_actual_v1", "AI_REQUEST_COST_LIMIT_MODE": "operator_ceiling"}
        self.assertEqual(value, {**legacy, **additions})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 14)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        self.assertIn(profile, s.PROSTOSMS_UNLIMITED_PROFILES)
        self.assertIn(profile, s.ASSISTANT_MODES_PROFILES)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"AI_CUSTOMER_BILLING_MODE": "legacy"}, {"AI_CUSTOMER_BILLING_MODE": "postpay"},
                       {"AI_REQUEST_COST_LIMIT_MODE": "user_balance"}, {"AI_ASSISTANT_MODES": "disabled"},
                       {"AI_MINIMUM_FIXED_FEE": "disabled"}, {"AI_CREDIT_MODE": "routerai_at_cost"},
                       {"AI_CREDIT_RESERVATION_MODE": "full"}, {"YOOKASSA_FISCAL_PROFILE": "disabled"},
                       {"PHONE_SMS_GLOBAL_TOTAL_LIMIT": "1"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old, version in s.PROFILE_VERSIONS.items():
            if version >= 14: continue
            previous = {"DATABASE_URL": legacy["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(previous, old), encoded(previous))
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
            for key, setting in additions.items():
                with self.subTest(old=old, extra=key), self.assertRaises(b.BackupError): validate({**previous, key: setting}, old)
        with self.assertRaises(b.BackupError): validate(legacy)

    def test_postpay_v14_runtime_has_only_api_marker_and_rejects_ambient_billing(self):
        profile = s.POSTPAY_ACTUAL_PROFILE
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-actual-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api"); container["Image"] = image["local_id"]; container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        for key in ("AI_CUSTOMER_BILLING_MODE", "AI_REQUEST_COST_LIMIT_MODE"):
            bad = copy.deepcopy(current); bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(spec["services"]["api"]["secrets"], [{"source": "api_config", "target": "api.json"}])
        self.assertNotIn("secrets", spec["services"]["web"])

    def test_context64_v15_changes_only_input_cap_and_never_reinterprets_v14(self):
        profile = s.POSTPAY_CONTEXT64_PROFILE
        value = routerai_fixture(profile)
        legacy = routerai_fixture(s.POSTPAY_ACTUAL_PROFILE)
        self.assertEqual(value, {**legacy, "LLM_MAX_INPUT_BYTES": "65536"})
        self.assertEqual(legacy["LLM_MAX_INPUT_BYTES"], "8192")
        self.assertEqual(s.PROFILE_VERSIONS[profile], 15)
        self.assertIn(profile, s.CLOSED_ONLY_PROFILES)
        self.assertIn(profile, s.ASSISTANT_MODES_PROFILES)
        self.assertIn(profile, s.PROSTOSMS_UNLIMITED_PROFILES)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"LLM_MAX_INPUT_BYTES": "8192"}, {"LLM_MAX_INPUT_BYTES": "65535"},
                       {"LLM_MAX_INPUT_BYTES": "65537"}, {"LLM_MAX_INPUT_BYTES": "64000"},
                       {"ROUTERAI_MAX_OUTPUT_TOKENS": "8192"}, {"AI_MAXIMUM_REASONING_EFFORT": "high"},
                       {"AI_CUSTOMER_BILLING_MODE": "legacy"}, {"AI_REQUEST_COST_LIMIT_MODE": "user_balance"},
                       {"AI_MINIMUM_FIXED_FEE": "disabled"}, {"AI_ASSISTANT_MODES": "disabled"},
                       {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"PHONE_SMS_GLOBAL_TOTAL_LIMIT": "1"},
                       {"OPENAI_API_KEY": "synthetic-forbidden"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old, version in s.PROFILE_VERSIONS.items():
            if version >= 15: continue
            previous = {"DATABASE_URL": legacy["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(previous, old), encoded(previous))
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
        with self.assertRaises(b.BackupError): validate(legacy)

    def test_context64_v15_marker_and_startup_approval_remain_api_only(self):
        profile = s.POSTPAY_CONTEXT64_PROFILE
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-context64-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api"); container["Image"] = image["local_id"]; container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        for key in ("LLM_MAX_INPUT_BYTES", "AI_CUSTOMER_BILLING_MODE", "AI_REQUEST_COST_LIMIT_MODE"):
            bad = copy.deepcopy(current); bad["Config"]["Env"].append(key + "=65536")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, s.POSTPAY_ACTUAL_PROFILE)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(spec["services"]["api"]["secrets"], [{"source": "api_config", "target": "api.json"}])
        self.assertNotIn("secrets", spec["services"]["web"])
        self.assertEqual(spec["services"]["api"]["restart"], "no")
        self.assertNotIn("ports", spec["services"]["api"])


    def test_memory_v16_is_explicit_and_all_legacy_keysets_stay_closed(self):
        profile = s.POSTPAY_MEMORY_PROFILE
        value = routerai_fixture(profile)
        previous = routerai_fixture(s.POSTPAY_CONTEXT64_PROFILE)
        additions = {"LLM_MAX_INPUT_BYTES": "8388608", "AI_CONTEXT_STRATEGY": "model_window_memory_v1"}
        self.assertEqual(value, {**previous, **additions})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 16)
        for profiles in (s.CLOSED_ONLY_PROFILES, s.ASSISTANT_MODES_PROFILES, s.PROSTOSMS_UNLIMITED_PROFILES):
            self.assertIn(profile, profiles)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"LLM_MAX_INPUT_BYTES": "65536"}, {"LLM_MAX_INPUT_BYTES": "8388607"},
                       {"LLM_MAX_INPUT_BYTES": "8388609"}, {"AI_CONTEXT_STRATEGY": "legacy"},
                       {"AI_CONTEXT_STRATEGY": "unlimited"}, {"AI_CUSTOMER_BILLING_MODE": "legacy"},
                       {"AI_REQUEST_COST_LIMIT_MODE": "user_balance"}, {"AI_ASSISTANT_MODES": "disabled"},
                       {"AI_MINIMUM_FIXED_FEE": "disabled"}, {"ROUTERAI_MAX_OUTPUT_TOKENS": "8192"},
                       {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"PHONE_SMS_GLOBAL_TOTAL_LIMIT": "1"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old, version in s.PROFILE_VERSIONS.items():
            if version >= 16: continue
            before = {"DATABASE_URL": value["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(before, old), encoded(before))
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
            with self.subTest(old_strategy=old), self.assertRaises(b.BackupError):
                validate({**before, "AI_CONTEXT_STRATEGY": "model_window_memory_v1"}, old)
        with self.assertRaises(b.BackupError): validate(previous)

    def test_memory_v16_marker_cannot_be_replaced_by_ambient_configuration(self):
        profile = s.POSTPAY_MEMORY_PROFILE
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-memory-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api"); container["Image"] = image["local_id"]; container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        for key in ("LLM_MAX_INPUT_BYTES", "AI_CONTEXT_STRATEGY", "AI_CUSTOMER_BILLING_MODE"):
            bad = copy.deepcopy(current); bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, s.POSTPAY_CONTEXT64_PROFILE)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(spec["services"]["api"]["restart"], "no")
        self.assertNotIn("ports", spec["services"]["api"])
        self.assertNotIn("secrets", spec["services"]["web"])


    def test_native_search_v17_is_hash_bound_and_cannot_reinterpret_memory_v16(self):
        profile = s.POSTPAY_NATIVE_SEARCH_PROFILE
        value = routerai_fixture(profile)
        previous = routerai_fixture(s.POSTPAY_MEMORY_PROFILE)
        self.assertEqual(value, {**previous, "AI_MAXIMUM_WEB_SEARCH": "routerai_native_postpay_v1", "AI_MODES_DATA_NOTICE": "Synthetic offline native-web-search production-profile fixture only, not an operator notice or release approval. No provider requests or customer charges are permitted."})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 17)
        for profiles in (s.CLOSED_ONLY_PROFILES, s.ASSISTANT_MODES_PROFILES, s.PROSTOSMS_UNLIMITED_PROFILES):
            self.assertIn(profile, profiles)
        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)
        self.assertEqual(validate(value), encoded(value))
        for key in value:
            missing = dict(value); del missing[key]
            with self.subTest(missing=key), self.assertRaises(b.BackupError): validate(missing)
        for change in ({"AI_MAXIMUM_WEB_SEARCH": "disabled"}, {"AI_MAXIMUM_WEB_SEARCH": "routerai_native_candidate_v1"},
                       {"AI_MAXIMUM_WEB_SEARCH": "routerai_native_postpay_test_v1"}, {"AI_MAXIMUM_WEB_SEARCH": "unknown"},
                       {"AI_CONTEXT_STRATEGY": "legacy"}, {"LLM_MAX_INPUT_BYTES": "65536"},
                       {"AI_CUSTOMER_BILLING_MODE": "legacy"}, {"AI_REQUEST_COST_LIMIT_MODE": "user_balance"},
                       {"AI_MINIMUM_FIXED_FEE": "disabled"}, {"AI_MAXIMUM_REASONING_EFFORT": "high"},
                       {"YOOKASSA_FISCAL_PROFILE": "disabled"}, {"PHONE_SMS_GLOBAL_TOTAL_LIMIT": "1"}):
            with self.subTest(change=change), self.assertRaises(b.BackupError): validate({**value, **change})
        for old in set(s.PROFILE_VERSIONS) - set(s.POSTPAY_NATIVE_SEARCH_PROFILES):
            before = {"DATABASE_URL": value["DATABASE_URL"]} if old == s.PROFILE else routerai_fixture(old)
            self.assertEqual(validate(before, old), encoded(before))
            with self.subTest(old=old), self.assertRaises(b.BackupError): validate(value, old)
            with self.subTest(flag=old), self.assertRaises(b.BackupError):
                validate({**before, "AI_MAXIMUM_WEB_SEARCH": value["AI_MAXIMUM_WEB_SEARCH"]}, old)
        with self.assertRaises(b.BackupError): validate(previous)

    def test_native_search_v17_rejects_ambient_controls_and_old_version_permission(self):
        profile = s.POSTPAY_NATIVE_SEARCH_PROFILE
        self.assertEqual(s.profile_environment(profile), {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-native-search-v1"})
        image = {"local_id": "sha256:" + "c" * 64, "config_id": "sha256:" + "c" * 64}
        container = preparation_fixture.container("api"); container["Image"] = image["local_id"]; container["State"]["Dead"] = False
        current = detail(container, "api", image, "/tmp/api.json", profile)
        args = ("api", image, "citygo-fixture", ORIGIN, "/tmp/api.json", {"web_api": WEB_NETWORK, "database": "e" * 64})
        s.runtime(current, *args, profile)
        for key in ("AI_MAXIMUM_WEB_SEARCH", "LLM_MAX_INPUT_BYTES", "AI_CONTEXT_STRATEGY", "AI_CUSTOMER_BILLING_MODE"):
            bad = copy.deepcopy(current); bad["Config"]["Env"].append(key + "=synthetic-hidden")
            with self.subTest(ambient=key), self.assertRaises(b.BackupError): s.runtime(bad, *args, profile)
        with self.assertRaises(b.BackupError): s.runtime(current, *args, s.POSTPAY_MEMORY_PROFILE)
        now = int(time.time())
        permission = {"version": 17, "purpose": "citygo-release-start", "profile": profile,
                      "migration_approval_sha256": "a" * 64, "api_secret_sha256": "b" * 64,
                      "web_network_id": WEB_NETWORK, "approved_at": now - 1, "expires_at": now + 100,
                      "allow_start": True, "allow_traffic": False}
        self.assertEqual(s.approval(encoded(permission), now), permission)
        with self.assertRaises(b.BackupError): s.approval(encoded({**permission, "version": 16}), now)
        spec = s.compose_spec("citygo-fixture", ORIGIN, {"api": image, "web": image}, "/tmp/api.json", profile)
        self.assertEqual(spec["services"]["api"]["restart"], "no")
        self.assertNotIn("ports", spec["services"]["api"])
        self.assertNotIn("secrets", spec["services"]["web"])

    def test_v18_max_only_uses_a_separately_approved_secret(self):
        profile = s.POSTPAY_NATIVE_SEARCH_MAX_PROFILE
        old_profile = s.POSTPAY_NATIVE_SEARCH_PROFILE
        old = routerai_fixture(old_profile)
        value = routerai_fixture(profile)
        key = s.MAX_TOKEN_KEY
        self.assertEqual(value, {**old, key: "offline-synthetic-max-token"})
        self.assertEqual(s.PROFILE_VERSIONS[profile], 18)
        self.assertEqual(s.profile_environment(profile),
                         {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-native-search-max-v1"})

        def validate(data, selected=profile):
            with patch.object(t, "read_file", return_value=encoded(data)):
                return s.api_secret("/unused", selected)

        self.assertEqual(validate(value), encoded(value))
        self.assertEqual(validate(old, old_profile), encoded(old))
        with self.assertRaises(b.BackupError): validate(value, old_profile)
        with self.assertRaises(b.BackupError): validate(old)
        for change in ({"TELEGRAM_MINI_APP_BOT_TOKEN": value[key]}, {key: "x" * 15}, {key: "x" * 513},
                       {key: value[key] + " "}, {key: value[key] + "\u00e9"}, {key: value[key] + "\n"},
                       {"YOOKASSA_MODE": "disabled"}, {"AI_MAXIMUM_WEB_SEARCH": "disabled"}):
            with self.subTest(key=next(iter(change))), self.assertRaises(b.BackupError): validate({**value, **change})
        for length in (16, 512):
            boundary = {**value, key: "x" * length}
            self.assertEqual(validate(boundary), encoded(boundary))

        now = int(time.time())
        permission = {"version": 18, "purpose": "citygo-release-start", "profile": profile,
                      "migration_approval_sha256": "a" * 64, "api_secret_sha256": t.sha256(encoded(value)),
                      "web_network_id": WEB_NETWORK, "approved_at": now - 1, "expires_at": now + 100,
                      "allow_start": True, "allow_traffic": False}
        self.assertEqual(s.approval(encoded(permission), now), permission)
        with self.assertRaises(b.BackupError): s.approval(encoded({**permission, "version": 17}), now)
        self.assertNotEqual(t.sha256(encoded(old)), permission["api_secret_sha256"])

        # Keep the v18 credentials, but require a new version-bound start decision.
        chat = s.POSTPAY_NATIVE_SEARCH_MAX_CHAT_PROFILE
        self.assertEqual(validate(value, chat), encoded(value))
        with self.assertRaises(b.BackupError): validate({**value, "MAX_AI_CHAT_MODE": "postpay_actual_v1"}, chat)
        grant = {**permission, "version": 19, "profile": chat}
        self.assertEqual(s.approval(encoded(grant), now), grant)
        for wrong in ({**grant, "version": 18}, {**permission, "version": 19}, {**grant, "allow_traffic": True}):
            with self.assertRaises(b.BackupError): s.approval(encoded(wrong), now)
        self.assertIn(chat, s.CLOSED_ONLY_PROFILES)
        self.assertEqual(s.profile_environment(chat),
                         {"LLM_PROVIDER": "routerai", "CITYGO_AI_PROFILE": "postpay-native-search-max-chat-v1"})


def routerai_fixture(profile=s.ROUTERAI_PROFILE):
    if profile in s.MAX_BOT_PROFILES:
        return {**routerai_fixture(s.POSTPAY_NATIVE_SEARCH_PROFILE), s.MAX_TOKEN_KEY: "offline-synthetic-max-token"}
    if profile == s.POSTPAY_NATIVE_SEARCH_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "postpay-native-search-profile.fixture.json").read_bytes())
    if profile == s.POSTPAY_MEMORY_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "postpay-memory-profile.fixture.json").read_bytes())
    if profile == s.POSTPAY_CONTEXT64_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "postpay-context64-profile.fixture.json").read_bytes())
    if profile == s.POSTPAY_ACTUAL_PROFILE:
        return {**routerai_fixture(s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE),
                "AI_CUSTOMER_BILLING_MODE": "postpay_actual_v1",
                "AI_REQUEST_COST_LIMIT_MODE": "operator_ceiling"}
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_GIGACHAT_FLAT3_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_ASSISTANT_MODES_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_UNLIMITED_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROSTO_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_SMS_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_EMAIL_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_OVERDRAFT_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-fiscal-profile.fixture.json").read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_CN_PROFILE:
        return json.loads((Path(__file__).resolve().parent.parent / "fixtures" /
                           "routerai-citygo-10x-yookassa-live-cn-profile.fixture.json").read_bytes())
    name = "routerai-citygo-10x-profile.fixture.json" if profile in (s.CITYGO_10X_PROFILE, s.CITYGO_10X_YOOKASSA_LIVE_PROFILE) else "routerai-profile.fixture.json"
    value = json.loads((Path(__file__).resolve().parent.parent / "fixtures" / name).read_bytes())
    if profile == s.CITYGO_10X_YOOKASSA_LIVE_PROFILE:
        value.update(YOOKASSA_MODE="live", YOOKASSA_RECEIPT_MODE="npd_manual",
                     YOOKASSA_SHOP_ID="12345", YOOKASSA_SECRET_KEY="live_synthetic-not-live")
    return value


def enable_routerai_fixture(test, profile=s.ROUTERAI_PROFILE):
    test.api.write_bytes(encoded(routerai_fixture(profile)))
    test.start_approval = synthetic_start_approval(test.directory, test.authorization, test.api, profile=profile)


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux live operation and protected inputs")
class Startup(unittest.TestCase):
    def setUp(self):
        migration_fixture.Continuation.setUp(self)
        self.api = self.directory / "api.json"
        self.api.write_bytes(b'{"DATABASE_URL":"postgresql://citygo_api:synthetic@postgres:5432/citygo_pilot"}')
        self.api.chmod(0o600)
        self.start_approval = synthetic_start_approval(self.directory, self.authorization, self.api)
        self.start_events = []
        self.on_replace = lambda: None
        self.on_probe = lambda: None
        self.host.web_network = lambda: {"id": WEB_NETWORK, "peers": sorted(v["Id"] for v in self.host.values
            if v["Labels"]["com.docker.compose.service"] in ("api", "web") and v["State"]["Running"])}
        def replace(directory, spec):
            environment = spec["services"]["api"]["environment"]
            self.runtime_profile = next(profile for profile in s.PROFILE_VERSIONS
                if all(environment.get(key) == setting for key, setting in s.profile_environment(profile).items()))
            self.start_events.append("replace")
            self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
            with self.assertRaisesRegex(b.BackupError, "already-running"):
                with b.lock(self.state): pass
            for role, ident in (("api", "b" * 64), ("web", "c" * 64)):
                value = next(v for v in self.host.values if v["Labels"]["com.docker.compose.service"] == role)
                value["Id"] = ident; value["Image"] = spec["services"][role]["image"]
                value["State"].update(Status="running", Running=True, Dead=False, StartedAt="2026-09-26T00:00:00Z")
            self.on_replace()
        self.host.replace = replace
        def inspection(ident):
            value = next(v for v in self.host.values if v["Id"] == ident)
            role = value["Labels"]["com.docker.compose.service"]
            return detail(value, role, {"local_id": value["Image"], "config_id": value["Image"]}, self.api, getattr(self, "runtime_profile", s.PROFILE))
        self.host.detail = inspection
        def probe(): self.start_events.append("probe"); self.on_probe()
        self.host.probe = probe

    def start(self):
        return s.start(self.config, "b" * 40, ORIGIN, self.ingress, IMAGES, self.secret, self.api,
            allow_start=True, startup_authorization=self.start_approval, allow_stop=True, allow_upload=True,
            allow_migration=True, selection=self.selection, authorization=self.authorization,
            image_store_factory=lambda _: self.image_store, host_factory=lambda *_: self.host,
            storage_factory=lambda *_: self.store, encryptor=self.encrypt, min_free=0, transport_factory=lambda *_: self.transport)

    def test_success_same_lock_database_process_unchanged_and_access_still_closed(self):
        original = copy.deepcopy(self.host.values[0])
        result = self.start()
        self.assertEqual(self.host.values[0], original)
        self.assertEqual(self.start_events, ["replace", "probe", "probe"])
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertFalse(result["startup"]["worker_authorized"])
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse((self.state / w.ADMISSION).exists())
        self.assertEqual(len(list(self.state.glob("start-*.success.json"))), 1)
        self.assertNotIn("DATABASE_URL", json.dumps(result))
        with self.assertRaisesRegex(b.BackupError, "start-approval-used"): self.start()

    def test_routerai_approval_starts_only_pinned_profile_without_opening_traffic(self):
        enable_routerai_fixture(self)
        result = self.start()
        self.assertEqual(self.runtime_profile, s.ROUTERAI_PROFILE)
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertNotIn("synthetic-not-live", json.dumps(result))

    def test_routerai_profile_drift_refuses_before_any_stop(self):
        enable_routerai_fixture(self)
        value = routerai_fixture(); value["ROUTERAI_DATA_NOTICE"] += " changed"
        self.api.write_bytes(encoded(value))
        with self.assertRaisesRegex(b.BackupError, "start-binding"): self.start()
        self.assertEqual(self.host.events, []); self.assertFalse(self.pending.exists())

    def test_citygo_10x_approval_starts_closed_and_changed_payment_mode_refuses_before_stop(self):
        enable_routerai_fixture(self, s.CITYGO_10X_PROFILE)
        original = self.api.read_bytes()
        changed = routerai_fixture(s.CITYGO_10X_PROFILE); changed["YOOKASSA_MODE"] = "test"
        self.api.write_bytes(encoded(changed))
        with self.assertRaises(b.BackupError): self.start()
        self.assertEqual(self.host.events, []); self.assertFalse(self.pending.exists())
        self.api.write_bytes(original)
        # Failed approvals are intentionally not reusable, even after restoring bytes.
        self.start_approval = synthetic_start_approval(self.directory, self.authorization, self.api, profile=s.CITYGO_10X_PROFILE)
        result = self.start()
        self.assertEqual(self.runtime_profile, s.CITYGO_10X_PROFILE)
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertFalse(result["startup"]["worker_authorized"])
        self.assertNotIn("synthetic-not-live", json.dumps(result))

    def test_live_profile_starts_with_zero_quotas_and_retains_closed_access(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_PROFILE
        value = routerai_fixture(profile)
        value.update(dict.fromkeys(s.ROUTERAI_LIMITS, "0"))
        self.api.write_bytes(encoded(value))
        self.start_approval = synthetic_start_approval(self.directory, self.authorization, self.api, profile=profile)
        result = self.start()
        self.assertEqual(self.runtime_profile, profile)
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertFalse(result["startup"]["worker_authorized"])
        self.assertFalse((self.state / w.ADMISSION).exists())
        for hidden in ("live_synthetic-not-live", "YOOKASSA_SECRET_KEY", "ROUTERAI_API_KEY"):
            self.assertNotIn(hidden, json.dumps(result))

    def test_live_approval_binds_shop_key_mode_receipt_and_quotas_before_downtime(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_PROFILE
        original = routerai_fixture(profile)
        for change in ({"YOOKASSA_SHOP_ID": "54321"}, {"YOOKASSA_SECRET_KEY": "live_synthetic-other-key"},
                       {"YOOKASSA_MODE": "test"}, {"YOOKASSA_RECEIPT_MODE": "disabled"},
                       {"LLM_USER_DAILY_REQUEST_LIMIT": "0"}):
            self.api.write_bytes(encoded(original))
            self.start_approval = synthetic_start_approval(self.directory, self.authorization, self.api, profile=profile)
            self.api.write_bytes(encoded({**original, **change}))
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): self.start()
            self.assertEqual(self.host.events, []); self.assertFalse(self.pending.exists())
            self.assertEqual(self.start_events, []); self.assertEqual(self.store.calls, [])

    def test_cn_v5_starts_closed_without_admitting_traffic_worker_or_money(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_PROFILE
        enable_routerai_fixture(self, profile)
        result = self.start()
        self.assertEqual(self.runtime_profile, profile)
        self.assertEqual(s.approval(self.start_approval.path.read_bytes(), time.time())["version"], 5)
        self.assertTrue(self.host.closed); self.assertTrue(self.pending.exists())
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertFalse(result["startup"]["worker_authorized"])
        self.assertFalse((self.state / w.ADMISSION).exists())
        for hidden in ("live_SYNTHETIC_NOT_A_REAL_KEY", "synthetic-not-live", "ROUTERAI_API_KEY"):
            self.assertNotIn(hidden, json.dumps(result))

    def test_cn_v5_binds_exact_notice_key_country_resource_envelope_and_quota_bytes_before_stop(self):
        profile = s.CITYGO_10X_YOOKASSA_LIVE_CN_PROFILE
        original = routerai_fixture(profile)
        for change in ({"ROUTERAI_DATA_NOTICE": "A different synthetic notice"},
                       {"ROUTERAI_PRODUCTION_POLICY_ID": "b" * 64},
                       {"ROUTERAI_API_KEY": "synthetic-rotated-key"}, {"ROUTERAI_COUNTRY": "us"},
                       {"ROUTERAI_MAX_OUTPUT_TOKENS": "32768"}, {"LLM_MAX_INPUT_BYTES": "64000"},
                       {"YOOKASSA_SHOP_ID": "54321"}, {"YOOKASSA_SECRET_KEY": "live_synthetic-other-key"},
                       {"LLM_USER_DAILY_REQUEST_LIMIT": "1"}):
            self.api.write_bytes(encoded(original))
            self.start_approval = synthetic_start_approval(self.directory, self.authorization, self.api, profile=profile)
            self.api.write_bytes(encoded({**original, **change}))
            with self.subTest(keys=list(change)), self.assertRaises(b.BackupError): self.start()
            self.assertEqual(self.host.events, []); self.assertFalse(self.pending.exists())
            self.assertEqual(self.start_events, []); self.assertEqual(self.store.calls, [])

    def test_cn_fiscal_v6_starts_closed_and_binds_fiscal_choice_before_stop(self):
        profile=s.CITYGO_10X_YOOKASSA_LIVE_CN_FISCAL_PROFILE
        enable_routerai_fixture(self,profile)
        original=self.api.read_bytes()
        self.api.write_bytes(encoded({**routerai_fixture(profile), "YOOKASSA_FISCAL_PROFILE":"disabled"}))
        with self.assertRaises(b.BackupError): self.start()
        self.assertEqual(self.host.events,[]); self.assertEqual(self.start_events,[])
        self.assertFalse(self.pending.exists())
        self.api.write_bytes(original)
        self.start_approval=synthetic_start_approval(self.directory,self.authorization,self.api,profile=profile)
        result=self.start()
        self.assertEqual(self.runtime_profile,profile)
        self.assertEqual(s.approval(self.start_approval.path.read_bytes(),time.time())["version"],6)
        self.assertTrue(self.host.closed); self.assertTrue(self.pending.exists())
        self.assertFalse(result["startup"]["traffic_authorized"])
        self.assertFalse(result["startup"]["worker_authorized"])
        self.assertFalse((self.state/w.ADMISSION).exists())

    def test_migration_approval_cannot_authorize_start(self):
        self.start_approval.path.write_bytes(self.authorization.path.read_bytes())
        with self.assertRaises(b.BackupError): self.start()
        self.assertFalse(self.pending.exists()); self.assertEqual(self.start_events, [])

    def test_bad_secret_hash_refuses_before_downtime(self):
        self.api.write_bytes(self.api.read_bytes().replace(b"synthetic", b"changed"))
        with self.assertRaisesRegex(b.BackupError, "start-binding"): self.start()
        self.assertEqual(self.host.events, [])

    def test_changed_web_network_refuses_before_pause_backup_or_migration(self):
        w.open_admission(self.config)
        self.host.web_network = lambda: {"id": "d" * 64, "peers": []}
        with self.assertRaisesRegex(b.BackupError, "start-network-changed"): self.start()
        self.assertTrue((self.state / w.ADMISSION).exists())
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.host.events, [])
        self.assertEqual(self.store.calls, [])
        self.assertEqual(self.transport.events, [])
        self.assertEqual(self.start_events, [])

    def test_revocation_during_migration_never_replaces_apps(self):
        self.transport.on_execute = lambda: self.start_approval.path.unlink()
        with self.assertRaises(OSError): self.start()
        self.assertEqual(self.start_events, []); self.assertTrue(self.pending.exists())

    def test_unexpected_or_missing_web_peer_refuses_before_any_mutation(self):
        original = self.host.web_network
        w.open_admission(self.config)
        for peers in (original()["peers"] + ["d" * 64], original()["peers"][:-1]):
            self.host.web_network = lambda: {"id": WEB_NETWORK, "peers": peers}
            with self.subTest(peers=peers), self.assertRaisesRegex(b.BackupError, "start-network-peers"):
                self.start()
            self.assertTrue((self.state / w.ADMISSION).exists())
            self.assertFalse(self.pending.exists())
            self.assertEqual(self.host.events, [])
            self.assertEqual(self.store.calls, [])
            self.assertEqual(self.transport.events, [])
            self.assertEqual(self.start_events, [])

    def test_unverified_initial_container_is_not_a_valid_web_peer(self):
        self.host.values[2]["Image"] = "sha256:" + "d" * 64
        with self.assertRaisesRegex(b.BackupError, "container-image"): self.start()
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.host.events, [])
        self.assertEqual(self.transport.events, [])

    def test_replacement_failure_keeps_pending_and_consumed_approval_no_success(self):
        def fail(): raise b.BackupError("fixture-start-failed")
        self.on_replace = fail
        with self.assertRaisesRegex(b.BackupError, "fixture-start-failed"): self.start()
        self.assertTrue(self.pending.exists())
        self.assertTrue(list(self.state.glob("start-approval-*.used.json")))
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_revocation_on_outer_window_exit_leaves_no_success_receipt(self):
        original = s.c._migrated_window
        @contextmanager
        def revoke_on_exit(*args, **kwargs):
            with original(*args, **kwargs) as stage:
                yield stage
                self.start_approval.path.unlink()
        with patch.object(s.c, "_migrated_window", revoke_on_exit), self.assertRaises(OSError):
            self.start()
        self.assertEqual(self.start_events, ["replace", "probe"])
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_failed_outer_window_exit_leaves_no_success_receipt(self):
        original = s.c._migrated_window
        @contextmanager
        def fail_on_exit(*args, **kwargs):
            with original(*args, **kwargs) as stage:
                yield stage
            raise b.BackupError("fixture-finalization-failed")
        with patch.object(s.c, "_migrated_window", fail_on_exit), self.assertRaisesRegex(b.BackupError, "fixture-finalization-failed"):
            self.start()
        self.assertEqual(self.start_events, ["replace", "probe"])
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_health_failure_never_opens_or_writes_success(self):
        def fail(): raise b.BackupError("fixture-health-failed")
        self.on_probe = fail
        with self.assertRaisesRegex(b.BackupError, "fixture-health-failed"): self.start()
        self.assertTrue(self.host.closed); self.assertTrue(self.pending.exists())
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_service_stopping_during_window_finalization_has_no_success_receipt(self):
        original = s.c._migrated_window
        @contextmanager
        def stop_on_exit(*args, **kwargs):
            with original(*args, **kwargs) as stage:
                yield stage
            self.host.values[2]["State"].update(Status="exited", Running=False)
        with patch.object(s.c, "_migrated_window", stop_on_exit), self.assertRaisesRegex(b.BackupError, "start-unhealthy"):
            self.start()
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_service_restarted_during_window_finalization_has_no_success_receipt(self):
        original = s.c._migrated_window
        @contextmanager
        def restart_on_exit(*args, **kwargs):
            with original(*args, **kwargs) as stage:
                yield stage
            self.host.values[2]["State"]["StartedAt"] = "2026-09-26T00:00:02Z"
        with patch.object(s.c, "_migrated_window", restart_on_exit), self.assertRaisesRegex(b.BackupError, "start-process-changed"):
            self.start()
        self.assertTrue(self.pending.exists()); self.assertTrue(self.host.closed)
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_final_health_failure_cannot_write_success_receipt(self):
        def fail_second_probe():
            if self.start_events.count("probe") == 2:
                raise b.BackupError("fixture-final-health-failed")
        self.on_probe = fail_second_probe
        with self.assertRaisesRegex(b.BackupError, "fixture-final-health-failed"): self.start()
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_final_receipt_has_maintenance_lock_and_no_worker_admission(self):
        original = b.atomic_json
        observed = []
        def write(path, value):
            if path.name.startswith("start-") and path.name.endswith(".success.json"):
                with self.assertRaisesRegex(b.BackupError, "already-running"):
                    with b.lock(self.state): pass
                self.assertFalse((self.state / w.ADMISSION).exists())
                observed.append(True)
            return original(path, value)
        with patch.object(b, "atomic_json", write): self.start()
        self.assertEqual(observed, [True])

    def test_revocation_during_final_runtime_inspection_has_no_success_receipt(self):
        original = self.host.detail
        def revoke(ident):
            result = original(ident)
            if self.start_events.count("probe") == 2 and self.start_approval.path.exists():
                self.start_approval.path.unlink()
            return result
        self.host.detail = revoke
        with self.assertRaises(OSError): self.start()
        self.assertFalse(list(self.state.glob("start-*.success.json")))

    def test_process_restart_during_health_is_not_success(self):
        self.on_probe = lambda: self.host.values[2]["State"].update(StartedAt="2026-09-26T00:00:01Z")
        with self.assertRaisesRegex(b.BackupError, "start-process-changed"): self.start()

    def test_postgres_restart_is_detected(self):
        self.on_replace = lambda: self.host.values[0]["State"].update(StartedAt="2026-09-26T00:00:01Z")
        with self.assertRaisesRegex(b.BackupError, "container-replaced"): self.start()

    def test_old_api_restarted_at_start_boundary_is_not_replaced(self):
        original = self.host.web_network
        def network():
            result = original()
            if list(self.state.glob("start-approval-*.used.json")):
                self.host.values[2]["State"].update(Status="running", Running=True)
            return result
        self.host.web_network = network
        with self.assertRaisesRegex(b.BackupError, "writer-active"): self.start()
        self.assertEqual(self.start_events, [])

    def test_rogue_database_endpoint_is_detected(self):
        self.on_replace = lambda: self.host.extra_peers.append("d" * 64)
        with self.assertRaisesRegex(b.BackupError, "start-network-changed"): self.start()


if __name__ == "__main__": unittest.main()
