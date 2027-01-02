package instancewire

import "testing"

func TestCloneTransferAddressPrefersDisplayHost(t *testing.T) {
	const path = "/gsm/file-transfer/11111111111111111111111111111111/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	for _, tc := range []struct{ endpoint, host, want string }{
		{"https://127.0.0.1:4941", "example.test", "https://example.test:4941"},
		{"http://[::1]:4941", "2001:db8::1", "http://[2001:db8::1]:4941"},
		{"https://agent.example.test", "2001:db8::2", "https://[2001:db8::2]"},
		{"http://127.0.0.1:4941", "", "http://127.0.0.1:4941"},
		{"https://agent.example.test:4941", "", "https://agent.example.test:4941"},
	} {
		got, err := cloneTicketAddress(tc.endpoint, tc.host, tc.endpoint+path)
		if err != nil || got != tc.want+path {
			t.Errorf("对外地址应只替换主机：%s, %v", got, err)
		}
	}
}
