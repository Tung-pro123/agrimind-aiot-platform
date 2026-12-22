"use client";

import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";

interface TrendLine {
  key: string;
  name: string;
  color: string;
}

interface SensorTrendPanelProps {
  data: Record<string, unknown>[];
  lines: TrendLine[];
  title: string;
}

export default function SensorTrendPanel({ data, lines, title }: SensorTrendPanelProps) {
  return <section className="clean-card overflow-hidden">
    <header className="p-5 border-b border-slate-100">
      <h2 className="font-bold text-slate-800">{title}</h2>
      <p className="text-xs text-slate-500 mt-1">Tối đa 25 lần đo gần nhất</p>
    </header>
    <div className="p-5 space-y-5">
      {lines.map(line => {
        const hasData = data.some(point => typeof point[line.key] === "number");
        return <div key={line.key} className="px-1">
          <h3 className="text-sm font-medium text-slate-700">{line.name}</h3>
          {!hasData ? <p className="py-4 text-sm text-slate-500">Chưa có số đo.</p> :
            <div className="h-[170px] min-w-0">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data} margin={{ top: 10, right: 25, left: -12, bottom: 5 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                  <XAxis dataKey="time" tick={{ fill: "#64748b", fontSize: 11 }} minTickGap={25} />
                  <YAxis tick={{ fill: "#64748b", fontSize: 11 }} domain={["auto", "auto"]} />
                  <Tooltip />
                  <Line type="linear" dataKey={line.key} name={line.name} stroke={line.color} strokeWidth={2} dot={{ r: 2 }} activeDot={{ r: 4 }} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>}
        </div>;
      })}
    </div>
  </section>;
}
