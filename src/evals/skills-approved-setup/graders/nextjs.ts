import { defineGraders } from '@/src/graders'
import { installsApprovedSkills } from '../../add-auth/graders/init-command'
import { graders as addAuthNextjs } from '../../add-auth/graders/nextjs'

// The add-auth Next.js checks, with the skills check flipped: this eval's user approved skills.
const { skips_declined_skills: _declined, ...nextjsGraders } = addAuthNextjs

export const graders = defineGraders({
  ...nextjsGraders,
  installs_approved_skills: installsApprovedSkills,
})
