// friends.js — the Community page: friends, friend requests, DMs and group chats.
// Everything from the server is put on the page with textContent (via el()), never innerHTML.

const POLL_MESSAGES_MS = 3000; // check the open chat for new messages every 3 seconds
const POLL_LISTS_MS = 15000; // refresh friends and chats every 15 seconds

let me = null;
let friends = [];
let openChatId = null;
let lastMessageId = 0;

const friendsStatus = document.getElementById('friends-status');
const chatStatus = document.getElementById('chat-status');
const messagesEl = document.getElementById('messages');
const messageForm = document.getElementById('message-form');
const groupForm = document.getElementById('group-form');

// ---------------------------------------------------------------------------
// Friends
// ---------------------------------------------------------------------------

function personRow(person, buttons) {
  const li = el('li', 'person');
  li.append(el('span', 'person-name', person.username));
  const actions = el('span', 'actions');
  for (const [label, onClick, style] of buttons) {
    const b = el('button', style || null, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    actions.append(b);
  }
  li.append(actions);
  return li;
}

async function loadFriends() {
  const data = await authFetch('/api/friends');
  friends = data.friends;

  document.getElementById('incoming-list').replaceChildren(
    ...data.incoming.map((p) =>
      personRow(p, [
        ['Accept', () => friendAction('/api/friends/requests/' + p.id + '/accept', 'POST', 'You are now friends with ' + p.username + '.')],
        ['Decline', () => friendAction('/api/friends/' + p.id, 'DELETE', 'Request declined.'), 'secondary'],
      ])
    )
  );

  document.getElementById('outgoing-list').replaceChildren(
    ...data.outgoing.map((p) => {
      const row = personRow(p, [['Cancel', () => friendAction('/api/friends/' + p.id, 'DELETE', 'Request cancelled.'), 'secondary']]);
      row.querySelector('.person-name').append(el('span', 'muted', ' (sent)'));
      return row;
    })
  );

  const list = document.getElementById('friends-list');
  if (!friends.length) {
    list.replaceChildren(el('li', 'muted', 'No friends yet. Add someone by their username.'));
  } else {
    list.replaceChildren(
      ...friends.map((f) =>
        personRow(f, [
          ['Message', () => openDm(f)],
          ['Remove', () => removeFriend(f), 'secondary'],
        ])
      )
    );
  }
}

async function friendAction(url, method, doneMessage) {
  try {
    await authFetch(url, { method });
    friendsStatus.textContent = doneMessage;
    await loadFriends();
  } catch (err) {
    friendsStatus.textContent = err.message;
  }
}

async function removeFriend(friend) {
  if (!confirm('Remove ' + friend.username + ' from your friends?')) return;
  await friendAction('/api/friends/' + friend.id, 'DELETE', friend.username + ' removed.');
}

document.getElementById('add-friend-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('friend-username');
  const username = input.value.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    friendsStatus.textContent = 'Usernames are 3–20 letters, numbers or underscores.';
    return;
  }
  try {
    const result = await authFetch('/api/friends/requests', {
      method: 'POST',
      body: JSON.stringify({ username }),
    });
    friendsStatus.textContent =
      result.status === 'accepted' ? 'You are now friends with ' + username + '.' : 'Friend request sent to ' + username + '.';
    input.value = '';
    await loadFriends();
  } catch (err) {
    friendsStatus.textContent = err.message;
  }
});

// ---------------------------------------------------------------------------
// Chat list
// ---------------------------------------------------------------------------

async function loadChats() {
  const chats = await authFetch('/api/conversations');
  const list = document.getElementById('chat-list');
  if (!chats.length) {
    list.replaceChildren(el('li', 'muted', 'No chats yet. Message a friend to start one.'));
    return chats;
  }
  list.replaceChildren(
    ...chats.map((c) => {
      const li = el('li', 'chat-item' + (c.id === openChatId ? ' active' : ''));
      const button = el('button');
      button.type = 'button';
      button.append(el('span', 'chat-name', (c.isGroup ? '# ' : '') + c.title));
      button.append(el('span', 'chat-preview', c.lastMessage || 'No messages yet'));
      button.addEventListener('click', () => openChat(c));
      li.append(button);
      return li;
    })
  );
  return chats;
}

async function openDm(friend) {
  try {
    const { id } = await authFetch('/api/conversations/dm', {
      method: 'POST',
      body: JSON.stringify({ userId: friend.id }),
    });
    const chats = await loadChats();
    const chat = chats.find((c) => c.id === id);
    if (chat) await openChat(chat);
  } catch (err) {
    friendsStatus.textContent = err.message;
  }
}

// ---------------------------------------------------------------------------
// Group chats
// ---------------------------------------------------------------------------

document.getElementById('new-group-btn').addEventListener('click', () => {
  const box = document.getElementById('group-friends');
  if (!friends.length) {
    box.replaceChildren(el('p', 'muted', 'Add some friends first.'));
  } else {
    box.replaceChildren(
      ...friends.map((f) => {
        const label = el('label', 'check');
        const check = el('input');
        check.type = 'checkbox';
        check.value = String(f.id);
        label.append(check, el('span', null, f.username));
        return label;
      })
    );
  }
  groupForm.hidden = false;
  document.getElementById('group-name').focus();
});

document.getElementById('cancel-group-btn').addEventListener('click', () => {
  groupForm.hidden = true;
  groupForm.reset();
});

groupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = document.getElementById('group-name').value.trim();
  const memberIds = [...groupForm.querySelectorAll('#group-friends input:checked')].map((c) => Number(c.value));
  if (!name) return;
  if (!memberIds.length) {
    chatStatus.textContent = 'Pick at least one friend.';
    return;
  }
  try {
    const { id } = await authFetch('/api/conversations/group', {
      method: 'POST',
      body: JSON.stringify({ name, memberIds }),
    });
    groupForm.hidden = true;
    groupForm.reset();
    const chats = await loadChats();
    const chat = chats.find((c) => c.id === id);
    if (chat) await openChat(chat);
  } catch (err) {
    chatStatus.textContent = err.message;
  }
});

// ---------------------------------------------------------------------------
// The open chat
// ---------------------------------------------------------------------------

function formatTime(value) {
  const date = new Date(value);
  return isNaN(date) ? '' : date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function addMessages(messages) {
  if (!messages.length) return;
  const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
  for (const m of messages) {
    if (m.id <= lastMessageId) continue; // already shown
    const mine = m.senderId === me.id;
    const box = el('div', 'message' + (mine ? ' mine' : ''));
    const meta = el('div', 'meta');
    meta.append(el('span', 'sender', mine ? 'You' : m.sender));
    if (m.createdAt) meta.append(el('span', 'time', formatTime(m.createdAt)));
    box.append(meta, el('p', 'text', m.body));
    messagesEl.append(box);
    lastMessageId = m.id;
  }
  if (nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function openChat(chat) {
  openChatId = chat.id;
  lastMessageId = 0;
  messagesEl.replaceChildren();
  chatStatus.textContent = '';
  document.getElementById('chat-title').textContent = (chat.isGroup ? '# ' : '') + chat.title;
  document.getElementById('chat-members').textContent = chat.isGroup
    ? 'Members: ' + chat.members.map((m) => m.username).join(', ')
    : 'Direct message';
  messageForm.hidden = false;

  for (const item of document.querySelectorAll('.chat-item')) item.classList.remove('active');

  try {
    const messages = await authFetch('/api/conversations/' + chat.id + '/messages');
    addMessages(messages);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    if (!messages.length) chatStatus.textContent = 'No messages yet. Say hi!';
  } catch (err) {
    chatStatus.textContent = err.message;
  }
  document.getElementById('message-input').focus();
  loadChats().catch(() => {});
}

async function pollMessages() {
  if (!openChatId) return;
  const chatId = openChatId;
  try {
    const messages = await authFetch('/api/conversations/' + chatId + '/messages?after=' + lastMessageId);
    if (chatId === openChatId) addMessages(messages);
  } catch {
    // Network hiccup: try again on the next poll.
  }
}

messageForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('message-input');
  const body = input.value.trim();
  if (!body || !openChatId) return;
  try {
    await authFetch('/api/conversations/' + openChatId + '/messages', {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    input.value = '';
    chatStatus.textContent = '';
    await pollMessages();
    messagesEl.scrollTop = messagesEl.scrollHeight;
  } catch (err) {
    chatStatus.textContent = err.message;
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function start() {
  try {
    me = await loadMe();
    if (!me) {
      window.location.href = 'login.html';
      return;
    }
    await Promise.all([loadFriends(), loadChats()]);
  } catch (err) {
    friendsStatus.textContent = err.message;
    return;
  }
  setInterval(pollMessages, POLL_MESSAGES_MS);
  setInterval(() => {
    loadFriends().catch(() => {});
    loadChats().catch(() => {});
  }, POLL_LISTS_MS);
}
start();