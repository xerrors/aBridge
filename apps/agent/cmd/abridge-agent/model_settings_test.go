package main

import (
	"bytes"
	"log"
	"strings"
	"testing"
)

func TestModelSettingsUsesSystemDeepSeekKeyOnlyForOfficialEndpoint(t *testing.T) {
	env := map[string]string{"DEEPSEEK_API_KEY": "system-test-value"}
	get := func(name string) string { return env[name] }
	address, name, key, err := modelSettings(get)
	if err != nil || address != deepSeekURL || name != deepSeekModel || key != env["DEEPSEEK_API_KEY"] {
		t.Fatal("default DeepSeek configuration unavailable")
	}
	env["ABRIDGE_MODEL_URL"] = "https://custom.example/v1"
	env["ABRIDGE_MODEL"] = "custom-model"
	_, _, key, err = modelSettings(get)
	if err != nil || key != "" {
		t.Fatal("custom model endpoint must require its own credentials")
	}
}

func TestEndpointSupportsHTTPAndWarnsForRemoteCleartext(t *testing.T) {
	for _, test := range []struct {
		address string
		warn    bool
	}{
		{"http://bridge.example:8765/mcp", true},
		{"http://127.0.0.1:8765/mcp", false},
		{"https://bridge.example/mcp", false},
	} {
		t.Run(test.address, func(t *testing.T) {
			var stderr bytes.Buffer
			previous := log.Writer()
			log.SetOutput(&stderr)
			t.Cleanup(func() { log.SetOutput(previous) })
			if endpoint("ABRIDGE_MCP_URL", test.address) != test.address {
				t.Fatal("endpoint changed the configured address")
			}
			if strings.Contains(stderr.String(), "unencrypted HTTP") != test.warn {
				t.Fatalf("unexpected transport warning: %q", stderr.String())
			}
		})
	}
}
