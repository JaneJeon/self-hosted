package mcp

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	domainChatStorage "github.com/aldinokemal/go-whatsapp-web-multidevice/domains/chatstorage"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/infrastructure/whatsapp"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/utils"
	mcpHelpers "github.com/aldinokemal/go-whatsapp-web-multidevice/ui/mcp/helpers"
	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
	"go.mau.fi/whatsmeow/types"
)

const newChatRefusal = "Not sent. This connector only sends to chats where the other side has already written, because WhatsApp restricts accounts whose linked devices message new people. Do not retry with another tool or number format."

type messageLookup interface {
	GetMessages(filter *domainChatStorage.MessageFilter) ([]*domainChatStorage.Message, error)
}

// NewChatGuard stops agents from reaching people who have never written to this
// account. It wraps every tool, so a new send tool with the upstream name prefix
// is covered without further changes. A failed history lookup blocks the send.
func NewChatGuard(messages messageLookup) server.ToolHandlerMiddleware {
	return func(next server.ToolHandlerFunc) server.ToolHandlerFunc {
		return func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			name := request.Params.Name
			if name == "whatsapp_group_create" ||
				(name == "whatsapp_group_manage_participants" && !keepsMembership(request)) {
				return mcp.NewToolResultError("Not done. Ask the user to create groups and add members in the WhatsApp app, because WhatsApp restricts accounts whose linked devices do this."), nil
			}
			if !strings.HasPrefix(name, "whatsapp_send_") && name != "whatsapp_forward_message" {
				return next(ctx, request)
			}

			phone, err := request.RequireString("phone")
			if err != nil {
				return nil, err
			}
			deviceCtx, err := mcpHelpers.ContextWithDefaultDevice(ctx)
			if err != nil {
				return nil, err
			}
			device, _ := whatsapp.DeviceFromContext(deviceCtx)
			client := device.GetClient()
			utils.SanitizePhone(&phone)
			recipient, err := utils.ParseJID(phone)
			if err != nil {
				return nil, err
			}

			// History can be stored under the phone number or the hidden LID.
			recipient = utils.ResolveLIDToPhone(ctx, recipient, client)
			candidates := []types.JID{recipient}
			if lid := utils.ResolvePhoneToLID(ctx, recipient, client); !lid.IsEmpty() {
				candidates = append(candidates, lid)
			}
			deviceID := device.JID()
			if deviceID == "" {
				deviceID = device.ID()
			}
			if recipient.String() == deviceID {
				return next(ctx, request)
			}
			allowed, err := hasIncomingMessage(messages, deviceID, candidates)
			if err != nil {
				return nil, fmt.Errorf("not sent, could not check chat history: %w", err)
			}
			if allowed {
				return next(ctx, request)
			}
			return mcp.NewToolResultError(refusalFor(recipient, draftText(request))), nil
		}
	}
}

// keepsMembership reports whether the action adds nobody. Unknown actions count
// as adding, so a new upstream spelling is refused rather than let through.
func keepsMembership(request mcp.CallToolRequest) bool {
	switch request.GetString("action", "") {
	case "remove", "promote", "demote":
		return true
	}
	return false
}

func hasIncomingMessage(messages messageLookup, deviceID string, chats []types.JID) (bool, error) {
	fromMe := false
	for _, chat := range chats {
		found, err := messages.GetMessages(&domainChatStorage.MessageFilter{
			DeviceID: deviceID,
			ChatJID:  chat.String(),
			IsFromMe: &fromMe,
			Limit:    1,
		})
		if err != nil {
			return false, err
		}
		if len(found) > 0 {
			return true, nil
		}
	}
	return false, nil
}

func draftText(request mcp.CallToolRequest) string {
	parts := []string{}
	for _, key := range []string{"message", "caption", "link"} {
		if value := request.GetString(key, ""); value != "" {
			parts = append(parts, value)
		}
	}
	return strings.Join(parts, "\n")
}

func refusalFor(recipient types.JID, text string) string {
	if recipient.Server != types.DefaultUserServer {
		return newChatRefusal + " Ask the user to send it in the WhatsApp app."
	}
	digits := strings.Map(func(r rune) rune {
		if r < '0' || r > '9' {
			return -1
		}
		return r
	}, recipient.User)
	link := "https://wa.me/" + digits
	if text != "" {
		// wa.me reads "+" literally, so spaces must be %20.
		link += "?text=" + strings.ReplaceAll(url.QueryEscape(text), "+", "%20")
	}
	return newChatRefusal + " Give the user this link instead. It opens the chat with the text filled in, and they tap Send: " + link
}
