package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

func parsePorts(args []string) (uint16, uint16, error) {
	if len(args) != 2 {
		return 0, 0, errors.New("expected client and listener ports")
	}
	var ports [2]uint16
	for i, arg := range args {
		port, err := strconv.ParseUint(arg, 10, 16)
		if err != nil || port == 0 {
			return 0, 0, errors.New("invalid TCP port")
		}
		ports[i] = uint16(port)
	}
	return ports[0], ports[1], nil
}

type daemonReply struct {
	Path  string `json:"path,omitempty"`
	Error string `json:"error,omitempty"`
}

func runDaemon() error {
	scanner := bufio.NewScanner(os.Stdin)
	writer := bufio.NewWriter(os.Stdout)
	enc := json.NewEncoder(writer)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) == 0 {
			continue
		}
		var reply daemonReply
		client, listener, err := parsePorts(fields)
		if err != nil {
			reply.Error = err.Error()
		} else if image, lookupErr := peerExecutable(client, listener); lookupErr != nil {
			reply.Error = lookupErr.Error()
		} else {
			reply.Path = image
		}
		if err := enc.Encode(reply); err != nil {
			return err
		}
		if err := writer.Flush(); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func run(args []string) error {
	if len(args) == 1 && args[0] == "--daemon" {
		return runDaemon()
	}
	client, listener, err := parsePorts(args)
	if err != nil {
		return err
	}
	image, err := peerExecutable(client, listener)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(image)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
