import React from 'react';
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';

const sampleLineData = [
  { name: 'Jan', value: 400, previous: 240 },
  { name: 'Feb', value: 300, previous: 139 },
  { name: 'Mar', value: 500, previous: 380 },
  { name: 'Apr', value: 280, previous: 390 },
  { name: 'May', value: 590, previous: 480 },
  { name: 'Jun', value: 320, previous: 380 },
];

const sampleBarData = [
  { name: 'Mon', value: 120 },
  { name: 'Tue', value: 200 },
  { name: 'Wed', value: 150 },
  { name: 'Thu', value: 80 },
  { name: 'Fri', value: 260 },
  { name: 'Sat', value: 90 },
  { name: 'Sun', value: 140 },
];

const samplePieData = [
  { name: 'Completed', value: 540 },
  { name: 'Pending', value: 210 },
  { name: 'Failed', value: 90 },
];

const sampleAreaData = [
  { name: 'Week 1', value: 1000 },
  { name: 'Week 2', value: 1600 },
  { name: 'Week 3', value: 1200 },
  { name: 'Week 4', value: 2100 },
  { name: 'Week 5', value: 1800 },
];

const PIE_COLORS = ['#22c55e', '#f59e0b', '#ef4444'];

const ChartContainer = ({ title, subtitle, height = 300, children }) => (
  <div
    style={{
      width: '100%',
      maxWidth: 640,
      padding: 16,
      border: '1px solid #e5e7eb',
      borderRadius: 8,
      background: '#ffffff',
    }}
  >
    {title && (
      <div style={{ marginBottom: 12 }}>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>{title}</h3>
        {subtitle && (
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#6b7280' }}>
            {subtitle}
          </p>
        )}
      </div>
    )}
    <div style={{ width: '100%', height }}>{children}</div>
  </div>
);

export default {
  title: 'Design System/Charts',
  component: ChartContainer,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Chart primitives used across payment flows. Built on top of Recharts with consistent theming, tooltips, and responsive sizing.',
      },
    },
  },
  argTypes: {
    title: { control: 'text' },
    subtitle: { control: 'text' },
    height: { control: { type: 'number', min: 120, max: 600, step: 20 } },
  },
  tags: ['autodocs'],
};

export const LineChartStory = {
  name: 'Line Chart',
  args: {
    title: 'Transaction Volume',
    subtitle: 'Current period vs. previous period',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={sampleLineData}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
          <XAxis dataKey="name" />
          <YAxis />
          <Tooltip />
          <Legend />
          <Line
            type="monotone"
            dataKey="value"
            stroke="#2563eb"
            strokeWidth={2}
            name="Current"
          />
          <Line
            type="monotone"
            dataKey="previous"
            stroke="#9ca3af"
            strokeWidth={2}
            strokeDasharray="5 5"
            name="Previous"
          />
        </LineChart>
      </ResponsiveContainer>
    </ChartContainer>
  ),
};

export const BarChartStory = {
  name: 'Bar Chart',
  args: {
    title: 'Daily Payments',
    subtitle: 'Number of payments processed per day',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={sampleBarData}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
          <XAxis dataKey="name" />
          <YAxis />
          <Tooltip />
          <Bar dataKey="value" fill="#2563eb" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </ChartContainer>
  ),
};

export const PieChartStory = {
  name: 'Pie Chart',
  args: {
    title: 'Payment Status Breakdown',
    subtitle: 'Distribution of payment outcomes',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie
            data={samplePieData}
            dataKey="value"
            nameKey="name"
            cx="50%"
            cy="50%"
            outerRadius={90}
            label
          >
            {samplePieData.map((entry, index) => (
              <Cell key={entry.name} fill={PIE_COLORS[index % PIE_COLORS.length]} />
            ))}
          </Pie>
          <Tooltip />
          <Legend />
        </PieChart>
      </ResponsiveContainer>
    </ChartContainer>
  ),
};

export const AreaChartStory = {
  name: 'Area Chart',
  args: {
    title: 'Cumulative Volume',
    subtitle: 'Total volume over time',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={sampleAreaData}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
          <XAxis dataKey="name" />
          <YAxis />
          <Tooltip />
          <Area
            type="monotone"
            dataKey="value"
            stroke="#2563eb"
            fill="#bfdbfe"
          />
        </AreaChart>
      </ResponsiveContainer>
    </ChartContainer>
  ),
};

export const EmptyState = {
  name: 'Empty State',
  args: {
    title: 'Transaction Volume',
    subtitle: 'No data available for the selected period',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          color: '#9ca3af',
          fontSize: 14,
        }}
      >
        No data to display
      </div>
    </ChartContainer>
  ),
};

export const LoadingState = {
  name: 'Loading State',
  args: {
    title: 'Transaction Volume',
    subtitle: 'Loading chart data…',
    height: 300,
  },
  render: (args) => (
    <ChartContainer {...args}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          color: '#9ca3af',
          fontSize: 14,
        }}
      >
        Loading…
      </div>
    </ChartContainer>
  ),
};