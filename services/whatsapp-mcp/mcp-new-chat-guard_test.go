package mcp

import (
	"context"
	"errors"
	"strings"
	"testing"

	domainChatStorage "github.com/aldinokemal/go-whatsapp-web-multidevice/domains/chatstorage"
	"github.com/mark3labs/mcp-go/mcp"
	"go.mau.fi/whatsmeow/types"
)

type stubMessages struct {
	incoming map[string]bool
	err      error
}

func (s stubMessages) GetMessages(filter *domainChatStorage.MessageFilter) ([]*domainChatStorage.Message, error) {
	if s.err != nil {
		return nil, s.err
	}
	if filter.IsFromMe == nil || *filter.IsFromMe {
		return nil, errors.New("must look for messages from the other side only")
	}
	if s.incoming[filter.ChatJID] {
		return []*domainChatStorage.Message{{ChatJID: filter.ChatJID}}, nil
	}
	return nil, nil
}

func user(number string) types.JID { return types.NewJID(number, types.DefaultUserServer) }

func TestChatNeedsAMessageFromTheOtherSide(t *testing.T) {
	lid := types.NewJID("999", "lid")
	messages := stubMessages{incoming: map[string]bool{user("100").String(): true, lid.String(): true}}
	for _, test := range []struct {
		name  string
		chats []types.JID
		want  bool
	}{
		{"known number", []types.JID{user("100")}, true},
		{"new number", []types.JID{user("200")}, false},
		{"history stored under the LID", []types.JID{user("300"), lid}, true},
	} {
		got, err := hasIncomingMessage(messages, "device", test.chats)
		if err != nil || got != test.want {
			t.Fatalf("%s: got %v, %v", test.name, got, err)
		}
	}
	if _, err := hasIncomingMessage(stubMessages{err: errors.New("locked")}, "device", []types.JID{user("100")}); err == nil {
		t.Fatal("a failed lookup must not look like an answer")
	}
}

func TestRefusalLinkCarriesTheDraft(t *testing.T) {
	text := refusalFor(user("82-2-123"), "안녕 a+b\nnext & last")
	want := "https://wa.me/822123?text=%EC%95%88%EB%85%95%20a%2Bb%0Anext%20%26%20last"
	if !strings.HasSuffix(text, want) {
		t.Fatalf("unexpected link in %q", text)
	}
	if strings.Contains(refusalFor(types.NewJID("1", types.GroupServer), "x"), "wa.me") {
		t.Fatal("a group has no wa.me link")
	}
}

func TestGroupMembershipCanShrinkButNotGrow(t *testing.T) {
	passed := false
	guarded := NewChatGuard(stubMessages{})(func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		passed = true
		return mcp.NewToolResultText("ok"), nil
	})
	for _, test := range []struct {
		tool, action string
		want         bool
	}{
		{"whatsapp_group_create", "", false},
		{"whatsapp_group_manage_participants", "add", false},
		{"whatsapp_group_manage_participants", "ADD", false},
		{"whatsapp_group_manage_participants", "remove", true},
		{"whatsapp_list_chats", "", true},
	} {
		passed = false
		request := mcp.CallToolRequest{}
		request.Params.Name = test.tool
		request.Params.Arguments = map[string]any{"action": test.action}
		result, err := guarded(context.Background(), request)
		if err != nil || passed != test.want || result.IsError == test.want {
			t.Fatalf("%s %q: passed=%v err=%v", test.tool, test.action, passed, err)
		}
	}
}
