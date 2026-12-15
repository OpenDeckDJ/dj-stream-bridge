//go:build embedpayload

package main

import _ "embed"

//go:embed payload.zip
var embeddedPayload []byte

//go:embed payload.sha256
var embeddedPayloadHash string

//go:embed app.ico
var embeddedIcon []byte
