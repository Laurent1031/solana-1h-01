# solana-1h-01

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=solana-1h-01)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Laurent1031/solana-1h-01/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=solana-1h-01)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Laurent1031/solana-1h-01/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=solana-1h-01)

Entry for the make.fun "Solana 1H Bar Paper Sprint" bounty: `main.ts` is a long-only paper-trading bot for hourly Solana bars. It holds a small equal-weight core in every symbol, raises positions toward a volatility-scaled target in stages when a symbol is oversold (20-bar z-score at or under -1.5 and RSI(14) at or under 35, with an up-tick confirmation; the first dip buy reaches 60% of the target and the full target needs a z-score at or under -1.8), trims back to core size when overbought (z-score at or over +1.5 or RSI at or over 65), and hard-stops any position 12% under cost.
