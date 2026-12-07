package systemupgrade

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
)

const releaseSignatureDomain = "gsm-agent/release-manifest/ed25519/v1\x00"

type signatureEnvelope struct {
	FormatVersion uint32 `json:"formatVersion"`
	KeyID         string `json:"keyId"`
	Signature     string `json:"signature"`
}

func keyID(key []byte) string {
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:])
}

func verifySignature(manifest, envelope, key []byte) bool {
	if len(key) != ed25519.PublicKeySize || len(manifest) == 0 || len(envelope) == 0 {
		return false
	}
	var sig signatureEnvelope
	if !strictJSON(envelope, &sig) || sig.FormatVersion != 1 || sig.KeyID != keyID(key) {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(sig.Signature)
	if err != nil || len(raw) != ed25519.SignatureSize || base64.StdEncoding.EncodeToString(raw) != sig.Signature {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(key), append([]byte(releaseSignatureDomain), manifest...), raw)
}
