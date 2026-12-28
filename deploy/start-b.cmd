@echo off
REM start-b.cmd — 同机双实例关门验收 B 侧（spec 002-2 §2.4）
REM 实例 B：端口 18972，数据根 ~/.dsh-edge-b（全部账本与 A 隔离）。
REM 用法：deploy\start-b.cmd
dsh --profile web --patch "%~dp0instance-b.yml" --host 127.0.0.1 --port 18972 --no-open
