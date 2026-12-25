# Editable dictation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Редактирование текста сразу после остановки.

**Architecture:** Существующий RPC local возвращает текст. После InsertText завершать запись без submitNative в режиме подтверждения.

**Tech Stack:** Desktop 2.6.7, TypeScript, node:test.

**Spec:** [Согласованный сценарий](../specs/2026-12-26-edit-dictation-design.md)

## Global Constraints
Без изменения голосового режима, без управления мышью.

## Review Focus
Вложения, повторная диктовка, отмена, ошибка распознавания, ограничение 120 с.

### Task 1: AV-6 — текст в редакторе
**Files:** `gui/init.ts`, `test/gui.test.mjs`, `README.md`.
**Interfaces:** `stop(limit:boolean)`, `sendText` и `Composer.InsertText`.

- [ ] Проверить `assert.equal(state.text,'черновик\nраспознано')`, `assert.equal(state.submits,undefined)` в обоих редакторах, повтор после правок, отмену, ошибку и лимит.
- [ ] `node --test test/gui.test.mjs`: увидеть отсутствие текста после «Стоп».
- [ ] Запускать распознавание при остановке, сохранять решение об отправке при повторе, вернуть фокус в редактор.
- [ ] `npm.cmd test`: все тесты проходят. Проверить локальный синтез.
- [ ] `git commit -m "Leave confirmed dictation in the composer"` по изменённым путям.
