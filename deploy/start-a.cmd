@echo off
REM start-a.cmd — 同机双实例关门验收 A 侧（spec 002-2 §2.4）
REM 实例 A：端口 18971，数据根 ~/.dsh-edge-a（全部账本与 B 隔离）。
REM 用法：deploy\start-a.cmd
dsh --profile web --patch "%~dp0instance-a.yml" --host 127.0.0.1 --port 18971 --no-open
