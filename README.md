# Neon Core

The shared base for the Neon extensions for SillyTavern. Neon Digital, Neon Pregnancy and Neon Family need it: without it they pause and change nothing.

## What it does
- **Scene bar:** shows the date, time, place, weather and who's there under the AI's replies.
- **Story clock:** counts the days that pass in your story. Neon Pregnancy uses it.
- **Core panel:** open it with the connected dots button, or by clicking the scene bar.
  - **Scene:** the current scene. Correct anything that's wrong (**Change** corrects it again, **Undo** takes it back), and answer Core's questions about time.
  - **Timeline:** where the story has been, day by day.
  - **Places:** rename places, combine them, or put rooms under a place.
  - **People:** everyone the Neon extensions can offer you in a list. Remove someone you no longer want there, or put them back. Their texts, pregnancies and children stay. Someone you removed can also be deleted permanently from this chat's Neon data. A copy goes to Neon Backups first.
  - **Knowledge:** what each person has seen, heard or been told. **Find new facts** asks your AI to read the messages it hasn't read yet. You can also add a fact, edit one or remove it. Removed facts can be put back or deleted permanently. Neon Digital uses the facts when it generates texts.
  - **Settings:** choose what the scene shows, and undo your answers and corrections.
- **Neon buttons:** one stack near the bottom right, or one **Neon** button near the message box on a phone. A number on a button means a question is waiting for you.
- **Neon Backups** (in SillyTavern's Extensions menu): copies of your Neon data saved before some updates, with Restore.
- **Neon preset:** keeps one Tone, one Pacing and one Length switched on.

## What it needs
- SillyTavern.
- For the scene: the Neon preset (v2.0.22 or newer). It asks the AI for one short scene line in each reply. The two Neon scene regexes keep that line tidy.

## Install
1. In SillyTavern, click **Extensions** (the stacked blocks), then **Install extension**.
2. Paste `https://github.com/neon-x-chaos/neon-core` and install it.
3. Reload the page.

Already have a `neon-core` folder from a zip? Close SillyTavern and delete that folder from `public/scripts/extensions/third-party` first. Your data is kept.

Update: **Extensions > Manage extensions**, then the update button. Update all the Neon extensions together.

Full steps: https://claude.ai/artifact/A6977oen7i2RtK7mdxg5C3

## Good to know
- Core never changes your chat files. Corrections are saved in SillyTavern's settings and only change what you and the AI are shown.
- Core never makes up a date. Until the story gives one, it shows what the story says, or that it isn't set.
- When the date jumps a week or more and the story doesn't say why, Core asks you.

## What doesn't work yet
- Timeline entries can't be edited directly. Correct the scene on the reply, or change the place under **Places**.

## Remove it
Delete the `neon-core` folder. The other Neon extensions pause and keep their data until it's back.

## Preset and regex files
The `setup` folder holds the Neon preset and the 12 regex files. Import them once in SillyTavern, as the guide shows.
