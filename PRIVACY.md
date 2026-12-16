# Privacy policy

Stack? stores only what it needs to show a stack's panel, and never reads what people write.

## What it stores

For each stack, Stack? saves:

* the server, channel and panel message it belongs to
* the game, the number of players and the time, as the host typed them
* the Discord user IDs of the host and of everyone who pressed In, Tentative or Out, in the order they pressed
* the temporary role, if one was created, and which users have it
* who ended the stack, if it has ended

It does not store usernames, nicknames, avatars or messages.
Discord shows the names on the panel from the user IDs.

The data is kept in a database on the machine that runs the bot.
For the public Stack? bot, that is a private server run by the developer.
If you run your own copy, the data stays on your machine.

## What it reads

Stack? does not use Discord's Message Content intent, so Discord does not send it the text of messages, except for messages that mention the bot.
It uses only the fact that a message was posted in a channel it can see, so it knows when to move the panel back to the bottom.
It does not store the text, the author or anything else about those messages.

## How long it is kept

* An ended stack is kept so that it can be restarted.
* When a channel is deleted, its stacks are deleted.
* When Stack? is removed from a server, all of that server's stacks are deleted.
  If the bot is offline at the time, they are deleted the next time it starts.
* A temporary role is deleted from the server when its stack ends.
  If the bot is removed while a stack still has a role, the bot can no longer delete it, and a server admin can delete it by hand.

The bot's logs record stack IDs, user IDs and which button was pressed, to help fix problems.
They are kept on the same machine and are cleared each time the bot is updated.

## Sharing

Stack? does not share, sell or send your data anywhere except to Discord, which it needs to show the panel.
It has no analytics and no tracking.

## Permissions

* **View Channels, Send Messages, Send Messages in Threads and Embed Links:** to post the panel and keep it at the bottom of the channel.
* **Manage Roles:** to create, give and delete the temporary role for a stack.
  The role has no permissions of its own: it exists only to be mentioned.

## Removing your data

To delete everything Stack? holds for a server, remove the bot from the server.
To ask for anything else to be deleted, [open an issue](https://github.com/Nathan-Carpenter-Git/stack-bot/issues).

## Contact

Questions or problems: [open an issue](https://github.com/Nathan-Carpenter-Git/stack-bot/issues).

Last updated: December 16, 2026.
