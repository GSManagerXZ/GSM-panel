package systemupgrade

import (
	"testing"

	"golang.org/x/sys/windows"
)

func TestStandardDeploymentRegistryACL(t *testing.T) {
	const valid = "O:BAD:P(A;;KA;;;SY)(A;;KR;;;BU)(A;;KA;;;BA)"
	sd, err := windows.SecurityDescriptorFromString(valid)
	if err != nil || !protectedDeploymentKey(sd.String()) {
		t.Fatalf("应接受 Windows 转换后的受保护 ACL：%v；%v", sd, err)
	}
	for _, acl := range []string{
		"O:BUD:P(A;;KA;;;SY)(A;;KR;;;BU)(A;;KA;;;BA)",
		"O:BAD:(A;;KA;;;SY)(A;;KR;;;BU)(A;;KA;;;BA)",
		"O:BAD:P(A;;KA;;;SY)(A;;KA;;;BU)(A;;KA;;;BA)",
		valid + "(A;;KA;;;WD)",
	} {
		if protectedDeploymentKey(acl) {
			t.Errorf("不应信任注册表 ACL %q", acl)
		}
	}
}
